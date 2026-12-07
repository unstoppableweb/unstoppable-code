import { readFileSync, readdirSync, statSync } from 'node:fs';
import * as path from 'node:path';
import {
  createCanopyDispatcher,
  CanopyOperationError,
} from '@canopy/core-runtime';
import {
  PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
  type PipelineDefinitionImportParams,
  type PipelineDefinitionImportResult,
} from '@canopy/protocol/canopy-core';
import {
  BROWSER_CONTROLLER_CHANNELS,
  REMOTE_COMMAND_CHANNELS,
} from '@canopy/protocol/remote-control/channels';
import type * as ImportModule from '../daemon-pipeline-definition-import';
import type { DaemonPipelineOwnerImportClient } from '../daemon-pipeline-definition-import';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../electron-daemon-host';
import { INTERFACE_RELAY_ALLOWLIST } from '../renderer-relay/interface-allowlist.generated';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { ScriptHookSettingsRefusedError } from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
import type { CoreWorkspaceHooksUpdateParams } from '@canopy/protocol/canopy-core';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  createDaemonHookSettingsRoute,
  DAEMON_HOOK_SETTINGS_PLATFORMS,
  registerDaemonHookSettingsRoute,
  routeWorkspaceHooksUpdate,
  type DaemonHookSettingsClient,
  type DaemonHookSettingsRoute,
  type DaemonHookSettingsRouteOptions,
} from '../../lib/daemon-hook-settings-route';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import { projectedWorkspaceGuardedCommands } from '../workspace-guarded-dispatch';
import {
  runWorkspaceMetadataProjection,
  takeWorkspaceMetadataProjection,
  WorkspaceMetadataProjectionAnswered,
} from '../workspace-metadata-dispatch';
import {
  bridgeCaller,
  FakeSender,
  localCaller,
} from './daemon-files-route-harness';
import {
  ELECTRON_DAEMON_OWNER_DEFINITIONS,
  type ElectronDaemonOwnerClient,
} from '../electron-daemon-owner';
import {
  PIPELINE_DEFINITION_AGENT_CALLER,
  PIPELINE_DEFINITION_DESKTOP_CALLER,
  PIPELINE_DEFINITION_REMOTE_CONTROL_CALLER,
} from '../pipeline-definition-dispatch';

/*
 * CAN-7523: the import's desktop half. Electron main sends it to the daemon
 * only over its owner connection, a refusal there is never applied in the
 * app instead, and Remote Control and Portal installs of a curated workflow
 * still go through main, which imports in process. Mike approved owner proof
 * as the import's grant as a stopgap until E1 (CAN-4729).
 */

const NOT_OWNER = new Error('This app is not the daemon owner.');
jest.mock('../electron-daemon-owner', () => ({
  ...jest.requireActual<object>('../electron-daemon-owner'),
  isDaemonOwnerUnavailable: (error: unknown): boolean => error === NOT_OWNER,
}));

const IMPORT = 'core.pipeline.definition.import';
const MAIN = path.join(__dirname, '..', '..');

function params(idempotencyKey: string): PipelineDefinitionImportParams {
  return {
    remoteDefinitionId: 'curated:review',
    targetScope: {},
    expectedRemoteVersion: 'f'.repeat(64),
    nameOverride: null,
    _meta: { idempotencyKey },
  };
}

async function loadImport(): Promise<typeof ImportModule> {
  return import('../daemon-pipeline-definition-import');
}

describe('the import goes to the daemon only over the owner connection (CAN-7523)', () => {
  it('refuses before sending when no owner session is open, retryable with the same key', async () => {
    const { createDaemonPipelineDefinitionImport } = await loadImport();
    const route = createDaemonPipelineDefinitionImport({
      ownerClient: () => Promise.reject(new Error('No daemon session.')),
    });
    await expect(route.import(params('no-session'))).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.pipeline.targetUnavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
  });

  it('refuses for good when this app is not the daemon owner', async () => {
    const { createDaemonPipelineDefinitionImport } = await loadImport();
    const route = createDaemonPipelineDefinitionImport({
      ownerClient: () => Promise.reject(NOT_OWNER),
    });
    await expect(route.import(params('not-owner'))).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.pipeline.targetUnavailable',
        retry: { kind: 'never' },
      },
    });
  });

  it("passes the daemon's own refusal through, and sends nothing anywhere else", async () => {
    const { createDaemonPipelineDefinitionImport } = await loadImport();
    const refusal = new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Refused.',
      retry: { kind: 'never' },
    });
    const instruction = jest.fn(() => Promise.reject(refusal));
    const route = createDaemonPipelineDefinitionImport({
      ownerClient: () => Promise.resolve({ instruction }),
    });
    await expect(route.import(params('refused'))).rejects.toBe(refusal);
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(instruction).toHaveBeenCalledWith(IMPORT, params('refused'), {});
  });

  it('answers with the daemon result over the owner client', async () => {
    const { createDaemonPipelineDefinitionImport } = await loadImport();
    const result: PipelineDefinitionImportResult = {
      definition: {
        definitionId: 'review-copy',
        scope: {},
        source: 'user',
        owner: null,
        name: 'Review',
        description: '',
        icon: '',
        enabled: true,
        readonly: false,
        format: 'yaml',
        revision: 1,
        checksum: 'c'.repeat(64),
        triggerTypes: [],
        executionScopes: [],
        createdAt: null,
        updatedAt: null,
        document: 'name: Review\n',
        normalized: null,
        diagnostics: [],
      },
      remoteDefinitionId: 'curated:review',
      remoteVersion: 'f'.repeat(64),
    };
    const instruction = jest.fn(() => Promise.resolve(result));
    const route = createDaemonPipelineDefinitionImport({
      ownerClient: () => Promise.resolve({ instruction }),
    });
    const signal = new AbortController().signal;
    await expect(
      route.import(params('owner'), {
        signal,
        metadata: { idempotencyKey: 'owner' },
      }),
    ).resolves.toBe(result);
    expect(instruction).toHaveBeenCalledWith(IMPORT, params('owner'), {
      signal,
      metadata: { idempotencyKey: 'owner' },
    });
  });

  it('keeps the import on the owner client: the leased peer client cannot carry it', () => {
    expect(Object.keys(ELECTRON_DAEMON_DEFINITIONS.instructions)).not.toContain(
      IMPORT,
    );
    expect(
      Object.keys(ELECTRON_DAEMON_OWNER_DEFINITIONS.instructions),
    ).toContain(IMPORT);
    const source = readFileSync(
      path.join(__dirname, '..', 'daemon-pipeline-definition-import.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/\bElectronDaemonClient\b/);
    // Type-checked: the owner client can serve as the import's client, and
    // the leased peer client cannot.
    const fromOwner = (
      client: ElectronDaemonOwnerClient,
    ): DaemonPipelineOwnerImportClient => client;
    const fromPeer = (
      client: ElectronDaemonClient,
      // @ts-expect-error -- the peer definitions do not carry the import.
    ): DaemonPipelineOwnerImportClient => client;
    expect([fromOwner, fromPeer]).toHaveLength(2);
    // Unselected: nothing in main composes it until the ownership switch.
    expect(mainSourcesImporting('daemon-pipeline-definition-import')).toEqual(
      [],
    );
  });

  it('pins every caller of the factory to the owner-session getter', () => {
    const callers = mainSourcesImporting('daemon-pipeline-definition-import');
    expect(callers.length).toBeLessThanOrEqual(1);
    for (const caller of callers)
      expect(
        ownerImportCallViolations(
          readFileSync(path.join(MAIN, caller), 'utf8'),
        ),
      ).toEqual([]);
    // The scan itself: it accepts the owner getter and refuses anything else.
    expect(
      ownerImportCallViolations(
        "import { getDaemonPipelineOwnerClient } from './electron-daemon-owner';\n" +
          'createDaemonPipelineDefinitionImport({ ownerClient: getDaemonPipelineOwnerClient });',
      ),
    ).toEqual([]);
    expect(
      ownerImportCallViolations(
        'createDaemonPipelineDefinitionImport({ ownerClient: () => getElectronDaemonClient() });',
      ),
    ).toEqual([
      'does not import getDaemonPipelineOwnerClient from electron-daemon-owner',
      'a call does not pass ownerClient: getDaemonPipelineOwnerClient',
    ]);
  });
});

describe('only Electron main imports in process (CAN-7523)', () => {
  const dispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: {},
      instructions: {
        [IMPORT]: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[IMPORT],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [IMPORT]: (): Promise<never> =>
          Promise.reject(
            new CanopyOperationError({
              kind: 'not_found',
              code: 'core.pipeline.remoteNotFound',
              message: 'Reached the import handler.',
              retry: { kind: 'never' },
            }),
          ),
      },
      streams: {},
    },
  });
  const run = (caller: CanopyCallerDescriptor): Promise<unknown> =>
    dispatcher.instruction(IMPORT, params(caller.clientInstanceId), {
      caller,
      metadata: { idempotencyKey: caller.clientInstanceId },
    });
  const cliClient: CanopyCallerDescriptor = {
    principalId: 'local-user',
    clientInstanceId: 'cli-in-process',
    authorityId: PIPELINE_DEFINITION_DESKTOP_CALLER.authorityId,
    interfaceKind: 'cli',
    grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
  };

  it("lets main's desktop caller reach the import, and refuses Remote Control, agents and the CLI", async () => {
    expect(PIPELINE_DEFINITION_DESKTOP_CALLER.grants).toContain(
      PIPELINE_GRANTS.ownerImport,
    );
    await expect(run(PIPELINE_DEFINITION_DESKTOP_CALLER)).rejects.toMatchObject(
      {
        payload: { code: 'core.pipeline.remoteNotFound' },
      },
    );
    for (const caller of [
      PIPELINE_DEFINITION_REMOTE_CONTROL_CALLER,
      PIPELINE_DEFINITION_AGENT_CALLER,
      cliClient,
    ])
      await expect(run(caller)).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
  });
});

describe('hook settings saves on the daemon route (CAN-4413)', () => {
  describe('the route', () => {
    /**
     * Electron main sends the local window's own hook saves to the daemon on
     * macOS and Linux (CAN-4413), with the execution context it captured for
     * them. Windows, a daemon latched or found unreachable before the send and
     * one that doesn't offer the operation keep the save in process, as does any
     * caller but the window's own IPC caller. After the send nothing falls back:
     * a lost answer is refused as "may have completed" after one send, and a
     * settings refusal keeps the in-process boundary's type.
     */
    const KEY = 'golden-key';
    const ORG = 'org:11111111-1111-4111-8111-111111111111';
    const SETS_HOOKS: CoreWorkspaceHooksUpdateParams = {
      workspaceId: 'golden-ws',
      change: {
        kind: 'replace',
        hooks: { worktree_created: [{ type: 'chat', prompt: 'review' }] },
      },
      _meta: { idempotencyKey: KEY },
    };
    const CLEARS_HOOKS: CoreWorkspaceHooksUpdateParams = {
      workspaceId: 'golden-ws',
      change: { kind: 'replace' },
      _meta: { idempotencyKey: KEY },
    };

    interface Harness {
      readonly run: (
        params?: CoreWorkspaceHooksUpdateParams,
      ) => Promise<unknown>;
      readonly instruction: jest.Mock<
        Promise<unknown>,
        [string, unknown, unknown]
      >;
      readonly session: jest.Mock;
      readonly capture: jest.Mock;
      readonly onFallback: jest.Mock;
      readonly connection: AbortController;
    }

    function harness(
      reply: () => Promise<unknown>,
      overrides: Partial<DaemonHookSettingsRouteOptions> & {
        offered?: boolean;
        context?: string;
      } = {},
    ): Harness {
      const connection = new AbortController();
      const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
        () => reply(),
      );
      const client = {
        instruction,
        signal: connection.signal,
        manifest: {
          has: (kind: string, name: string): boolean =>
            kind === 'operations' &&
            name === 'core.workspace.hooks.update' &&
            overrides.offered !== false,
        },
      } as unknown as DaemonHookSettingsClient;
      const session = jest.fn<Promise<DaemonHookSettingsClient>, []>(() =>
        Promise.resolve(client),
      );
      const capture = jest.fn<Promise<string | undefined>, []>(() =>
        Promise.resolve(overrides.context),
      );
      const onFallback = jest.fn();
      const route = createDaemonHookSettingsRoute({
        platform: 'darwin',
        session,
        unreachableReason: (error) =>
          error instanceof Error && error.message === 'unreachable'
            ? 'connection_lost'
            : null,
        onFallback,
        captureExecutionContext: capture,
        ...overrides,
      });
      return {
        run: (params = SETS_HOOKS) => route.run(params),
        instruction,
        session,
        capture,
        onFallback,
        connection,
      };
    }

    const caught = (pending: Promise<unknown>): Promise<unknown> =>
      pending.then(
        () => 'answered',
        (error: unknown) => error,
      );

    it('R1 selects macOS and Linux, and keeps Windows in process', () => {
      expect(DAEMON_HOOK_SETTINGS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: false,
      });
    });

    it('R2 sends a save that sets hooks once, with the context main captured', async () => {
      const h = harness(() => Promise.resolve({}), { context: ORG });
      await expect(h.run()).resolves.toBe(true);
      expect(h.instruction.mock.calls).toEqual([
        [
          'core.workspace.hooks.update',
          {
            ...SETS_HOOKS,
            _meta: { idempotencyKey: KEY, hookExecutionContext: ORG },
          },
          { signal: h.connection.signal },
        ],
      ]);
    });

    it('R3 sends null while organization projects are off, and no context for a save that sets no hooks', async () => {
      const off = harness(() => Promise.resolve({}));
      await off.run();
      expect(off.instruction.mock.calls[0]?.[1]).toMatchObject({
        _meta: { idempotencyKey: KEY, hookExecutionContext: null },
      });
      const clears = harness(() => Promise.resolve({}), { context: ORG });
      await clears.run(CLEARS_HOOKS);
      expect(clears.capture).not.toHaveBeenCalled();
      expect(clears.instruction.mock.calls[0]?.[1]).toEqual(CLEARS_HOOKS);
    });

    it('R4 keeps the save in process on Windows, on an unknown platform and while the daemon is latched, never opening a session', async () => {
      for (const overrides of [
        { platform: 'win32' as const },
        { platform: null },
        { reachable: (): boolean => false },
      ]) {
        const h = harness(() => Promise.resolve({}), overrides);
        await expect(h.run()).resolves.toBe(false);
        expect(h.session).not.toHaveBeenCalled();
        expect(h.capture).not.toHaveBeenCalled();
      }
    });

    it('R5 keeps the save in process when the daemon is unreachable before the send or does not offer the operation', async () => {
      const unreachable = harness(() => Promise.resolve({}), {
        session: () => Promise.reject(new Error('unreachable')),
      });
      await expect(unreachable.run()).resolves.toBe(false);
      expect(unreachable.onFallback.mock.calls).toEqual([['connection_lost']]);
      const notOffered = harness(() => Promise.resolve({}), { offered: false });
      await expect(notOffered.run()).resolves.toBe(false);
      expect(notOffered.instruction).not.toHaveBeenCalled();
    });

    it('R6 refuses a lost answer as "may have completed" after one send', async () => {
      for (const reply of [
        (): Promise<unknown> => Promise.reject(new Error('socket closed')),
        (): Promise<unknown> =>
          Promise.reject(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'lost',
              retry: { kind: 'same_idempotency_key' },
            }),
          ),
      ]) {
        const h = harness(reply);
        await expect(caught(h.run())).resolves.toMatchObject({
          payload: {
            kind: 'unavailable',
            details: { idempotencyKey: KEY },
            retry: { kind: 'same_idempotency_key' },
          },
        });
        expect(h.instruction).toHaveBeenCalledTimes(1);
      }
    });

    it('R7 answers a settings refusal as the in-process boundary types it, and any other refusal as typed', async () => {
      const notFound = harness(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: 'Repo r not found in project golden-ws',
            details: { reason: 'not-found' },
            retry: { kind: 'never' },
          }),
        ),
      );
      const refused = await caught(notFound.run());
      expect(refused).toBeInstanceOf(ScriptHookSettingsRefusedError);
      expect(refused).toMatchObject({ reason: 'not-found' });
      const denied = harness(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'permission_denied',
            message: 'This hook change is unavailable on this host.',
            retry: { kind: 'never' },
          }),
        ),
      );
      await expect(caught(denied.run())).resolves.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
    });

    describe('only the local window takes the route (CAN-4413)', () => {
      let sent: unknown[];
      let unregister: () => void;
      const route: DaemonHookSettingsRoute = {
        run: (params) => {
          sent.push(params);
          return Promise.resolve(true);
        },
      };
      beforeEach(() => {
        sent = [];
        unregister = registerDaemonHookSettingsRoute(route);
      });
      afterEach(() => unregister());

      const request = {
        workspaceId: 'golden-ws',
        change: { kind: 'replace' as const, hooks: undefined },
        source: 'desktop' as const,
      };

      it('W1 sends the window IPC caller main derived for its window', async () => {
        const local = localCaller(new FakeSender(7));
        await expect(routeWorkspaceHooksUpdate(request, local)).resolves.toBe(
          true,
        );
        expect(sent).toHaveLength(1);
      });

      it('W2 keeps every other caller in process, including the window-client principal rows', async () => {
        const sender = new FakeSender(7);
        const local = localCaller(sender);
        const relay = (surface: string): typeof local => ({
          ...local,
          principalId: `local-desktop-renderer:${surface}`,
          clientInstanceId:
            'renderer-relay:2f6c1c0e-58a9-4d6b-9a52-6d2f0c1e7b31',
        });
        for (const caller of [
          undefined,
          bridgeCaller(sender, 'controller'),
          {
            ...local,
            interfaceKind: 'mcp' as const,
            clientInstanceId: 'agent-action:chat-1',
          },
          relay('app-advisor'),
          relay('main'),
          { ...local, principalId: 'remote-device:controller' },
          { ...local, principalId: 'local-desktop-renderer:main' },
        ])
          await expect(
            routeWorkspaceHooksUpdate(request, caller),
          ).resolves.toBe(false);
        expect(sent).toEqual([]);
      });

      it('W3 keeps a read-only or fence-reserved workspace in process', async () => {
        const local = localCaller(new FakeSender(7));
        for (const workspaceId of ['shared-container-viewer'])
          await expect(
            routeWorkspaceHooksUpdate({ ...request, workspaceId }, local),
          ).resolves.toBe(false);
        expect(sent).toEqual([]);
      });
    });

    it('S1 main registers the route once at startup and settles routed saves at quit', () => {
      const index = readFileSync(join(__dirname, '../../index.ts'), 'utf8');
      expect(
        index.match(/registerDesktopDaemonHookSettingsRoute\(\);/g),
      ).toHaveLength(1);
      expect(index).toContain("'daemon-hook-settings'");
      expect(index).toContain('settleDaemonHookSettingsSaves');
    });
  });

  describe('the window funnel', () => {
    /**
     * Every hook settings save reaches main's boundary, `updateWorkspaceHooks`,
     * through the projected `core.workspace.hooks.update`. With the daemon route
     * registered, only the local desktop window's own IPC save is sent to the
     * daemon, writing nothing in process (CAN-4413). Every other caller runs the
     * core-runtime command in process, over main's manifest editor, so its
     * refusals are the boundary's own.
     */
    const run = jest.fn<
      ReturnType<DaemonHookSettingsRoute['run']>,
      Parameters<DaemonHookSettingsRoute['run']>
    >(() => Promise.resolve(true));
    let release: () => void = () => undefined;
    let dataDir = '';
    let originalDataDir: string | undefined;

    beforeEach(() => {
      run.mockClear();
      release = registerDaemonHookSettingsRoute({ run });
      dataDir = mkdtempSync(join(tmpdir(), 'can4413-funnel-'));
      originalDataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = dataDir;
    });
    afterEach(() => {
      release();
      if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = originalDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    });

    const caught = (pending: Promise<unknown>): Promise<unknown> =>
      pending.then(
        () => 'answered',
        (error: unknown) => error,
      );

    const WINDOW: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:7',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.workspace.write'],
    };

    const ipc = (
      caller: CanopyCallerDescriptor,
    ): ReturnType<typeof projectedWorkspaceGuardedCommands> =>
      projectedWorkspaceGuardedCommands({
        caller,
        dispatcher: {
          instruction: jest.fn(async (): Promise<never> => {
            const projection = takeWorkspaceMetadataProjection(
              'core.workspace.hooks.update',
            );
            if (projection) await runWorkspaceMetadataProjection(projection);
            throw new WorkspaceMetadataProjectionAnswered();
          }),
          query: jest.fn(),
        } as never,
      });

    const save = (
      workspaceId = 'golden-ws',
    ): Parameters<
      ReturnType<typeof projectedWorkspaceGuardedCommands>['updateHooks']
    >[0] => ({
      workspaceId,
      change: {
        kind: 'replace',
        hooks: { worktree_created: [{ type: 'chat', prompt: 'review' }] },
      },
      source: 'desktop',
    });

    it("F1 sends the local window's own save to the daemon once, writing nothing in process", async () => {
      await ipc(WINDOW).updateHooks(save());
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]?.[0]).toMatchObject({
        workspaceId: 'golden-ws',
        change: { kind: 'replace' },
      });
    });

    it("F2 runs any other caller's save in process, refused there as the boundary refuses it", async () => {
      const relay: CanopyCallerDescriptor = {
        ...WINDOW,
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:6f1c2a9e-1d55-4b0a-9c8e-0a1b2c3d4e5f',
      };
      const refused = await caught(ipc(relay).updateHooks(save()));
      expect(run).not.toHaveBeenCalled();
      expect(refused).toBeInstanceOf(ScriptHookSettingsRefusedError);
      expect(refused).toMatchObject({ reason: 'configuration-unavailable' });
    });

    it('F3 keeps a read-only scope in process with its own refusal', async () => {
      const refused = await caught(
        ipc(WINDOW).updateHooks(save(SHARED_CONTAINER_VIEWER_PROJECT_ID)),
      );
      expect(run).not.toHaveBeenCalled();
      expect(refused).toMatchObject({ reason: 'read-only-scope' });
    });

    it("F4 every hook settings channel saves through the window's projected core.workspace.hooks.update", () => {
      // project:save-hooks, workspace:save-hooks and workspace:save-repo-hooks
      // each hand their update to guardedCommands(event).updateHooks, which is
      // the projection F1-F3 drive, so the event's own caller decides the route.
      const source = readFileSync(
        join(__dirname, '../../ipc/hooks.ts'),
        'utf8',
      );
      for (const channel of [
        'projectSaveHooks',
        'workspaceSaveHooks',
        'workspaceSaveRepoHooks',
      ]) {
        const at = source.indexOf(`IPC_CHANNELS.${channel},`);
        expect(at).toBeGreaterThan(-1);
        const handler = source.slice(
          at,
          source.indexOf('registerIpcHandler(', at),
        );
        expect(handler).toContain('guardedCommands(event).updateHooks(update)');
      }
    });

    it('F5 main refuses a hookExecutionContext from any caller, capturing its own', async () => {
      const { desktopWorkspaceGuardedHost } =
        await import('../../lib/workspace-guarded-host');
      for (const hookExecutionContext of ['personal', null]) {
        const refused = await caught(
          desktopWorkspaceGuardedHost.updateHooks(
            {
              workspaceId: 'golden-ws',
              change: { kind: 'replace' },
              hookExecutionContext,
            },
            { caller: WINDOW, idempotencyKey: 'golden-key' },
          ),
        );
        expect(refused).toBeInstanceOf(ScriptHookSettingsRefusedError);
        expect(refused).toMatchObject({ reason: 'invalid-request' });
      }
      expect(run).not.toHaveBeenCalled();
    });
  });
});

describe('Remote Control and Portal curated installs go through main (CAN-7523)', () => {
  it("maps the remote install command to main's curated import channel only", () => {
    expect(REMOTE_COMMAND_CHANNELS['pipeline.installCurated']).toEqual({
      invoke: ['pipelines:curated-import'],
    });
    expect(BROWSER_CONTROLLER_CHANNELS).toContain('pipelines:curated-import');
  });

  it("serves that channel in main, importing with main's own caller", () => {
    const handlers = readFileSync(
      path.join(MAIN, 'pipelines', 'curated-pipeline-handlers.ts'),
      'utf8',
    );
    expect(handlers).toMatch(
      /PIPELINE_CHANNELS\.CURATED_IMPORT,[\s\S]{0,200}importCuratedPipeline\(\s*request,\s*resolveRemoteBridgeSender\(event\.sender\)\s*\?\s*'remote_control'\s*:\s*'desktop',?\s*\)/,
    );
    const catalog = readFileSync(
      path.join(MAIN, 'pipelines', 'curated-pipeline-catalog.ts'),
      'utf8',
    );
    const start = catalog.indexOf(
      'export async function importCuratedPipeline(',
    );
    expect(start).toBeGreaterThan(-1);
    const body = catalog.slice(start, catalog.indexOf('\nexport ', start + 1));
    // One argument: the import runs as main's desktop caller, by default.
    expect(body).toMatch(/importRemotePipeline\(\{[\s\S]*?\}\)(?:;|,\s*\);)/);
    expect(body).not.toMatch(/importRemotePipeline\(\{[\s\S]*?\},\s*\w/);
    const dispatch = readFileSync(
      path.join(__dirname, '..', 'pipeline-definition-dispatch.ts'),
      'utf8',
    );
    expect(dispatch).toMatch(
      /export async function importRemotePipeline\(\s*input: RemotePipelineImport,\s*caller: CanopyCallerDescriptor = PIPELINE_DEFINITION_DESKTOP_CALLER,/,
    );
  });

  it('gives no renderer, Portal or remote session the import itself', () => {
    // The profile layer's own check, for every profile and principal, is the
    // daemon golden's (pipeline-definition-owner-import.test.ts).
    const relay = readFileSync(
      path.join(
        __dirname,
        '..',
        'renderer-relay',
        'interface-allowlist.generated.ts',
      ),
      'utf8',
    );
    expect(relay).not.toContain(`'${IMPORT}'`);
  });
});

describe('the renderer relay never carries the import (CAN-7523)', () => {
  it('lists no import in any mode, and keeps the owner mode empty', () => {
    expect(Object.keys(INTERFACE_RELAY_ALLOWLIST)).toContain('owner');
    for (const [mode, kinds] of Object.entries(INTERFACE_RELAY_ALLOWLIST)) {
      expect({
        mode,
        carriesImport: kinds.instruction.includes(IMPORT),
      }).toEqual({ mode, carriesImport: false });
      if (mode === 'owner')
        expect(kinds).toEqual({ query: [], instruction: [], stream: [] });
    }
  });
});

/** Main's non-test sources that import `module`. */
/** How a source composing the factory strays from the owner-session getter. */
function ownerImportCallViolations(source: string): string[] {
  const violations: string[] = [];
  if (
    !/import\s*\{[^}]*\bgetDaemonPipelineOwnerClient\b[^}]*\}\s*from\s*'[./]*(?:canopy-runtime\/)?electron-daemon-owner'/.test(
      source,
    )
  )
    violations.push(
      'does not import getDaemonPipelineOwnerClient from electron-daemon-owner',
    );
  const calls = source.split('createDaemonPipelineDefinitionImport(').slice(1);
  if (
    calls.length === 0 ||
    calls.some(
      (call) =>
        !/^\s*\{\s*ownerClient:\s*getDaemonPipelineOwnerClient\s*,?\s*\}\s*\)/.test(
          call,
        ),
    )
  )
    violations.push(
      'a call does not pass ownerClient: getDaemonPipelineOwnerClient',
    );
  return violations;
}

function mainSourcesImporting(module: string): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const full = path.join(directory, entry);
      if (entry === '__tests__' || entry === 'node_modules') continue;
      if (statSync(full).isDirectory()) walk(full);
      else if (
        /\.tsx?$/.test(entry) &&
        !full.endsWith(`${module}.ts`) &&
        readFileSync(full, 'utf8').includes(`/${module}'`)
      )
        found.push(path.relative(MAIN, full));
    }
  };
  walk(MAIN);
  return found;
}
