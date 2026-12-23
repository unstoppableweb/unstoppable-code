import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { registerPipelineWorktreeReadsDesktopSuite } from './pipeline-worktree-reads-desktop-suite';
import { registerAutomationManageDesktopSuite } from './automation-manage-desktop-suite';
import { registerSummaryRouteDesktopSuite } from './summary-route-desktop-suite';
import { registerPipelineShareTargetsDesktopSuite } from './pipeline-share-targets-desktop-suite';
import * as path from 'node:path';
import {
  createCanopyDispatcher,
  CanopyOperationError,
} from '@canopy/core-runtime';
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime/runtime/errors';
import {
  CANOPY_INSTRUCTION_DEFINITIONS,
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_COWORK_LIST_MAX_ITEMS,
  CoreWorkspaceRepoRulesApplyErrorSchema,
  PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
  type PipelineDefinitionImportParams,
  type PipelineDefinitionImportResult,
} from '@canopy/protocol/canopy-core';
import {
  BROWSER_CONTROLLER_CHANNELS,
  REMOTE_COMMAND_CHANNELS,
} from '@canopy/protocol/remote-control/channels';
import {
  createCorePipelineDefinitionHandlers,
  pipelineDefinitionReplayKey,
} from '@canopy/core-runtime/node/pipeline';
import type * as ImportModule from '../daemon-pipeline-definition-import';
import type { DaemonPipelineOwnerImportClient } from '../daemon-pipeline-definition-import';
import type { DesktopPipelineDefinitionHandlers } from '../core-pipeline-definition-adapter';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../electron-daemon-host';
import { INTERFACE_RELAY_ALLOWLIST } from '../renderer-relay/interface-allowlist.generated';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  createDaemonWorkspaceMetadataRoute,
  forwardedIdempotencyKey,
  registerDaemonWorkspaceMetadataRoute,
  type DaemonWorkspaceMetadataClient,
} from '../../lib/daemon-workspace-metadata-route';
import { createOrgMemberMultiRepoSync } from '../../lib/org-member-multi-repo-sync';
import { readWorkspaceConfig } from '../../lib/workspace-persistence';
import type * as WorkspaceRepositories from '../../lib/workspace-repositories';
import type * as ChatProjects from '../../ipc/chat-projects';
import { CanopyClientError } from '@canopy/core-client';
import {
  createDaemonWorkspaceTypeConvertRoute,
  DAEMON_WORKSPACE_TYPE_CONVERT_PLATFORMS,
  mayHaveBeenConverted,
  registerDaemonWorkspaceTypeConvertRoute,
  routeWorkspaceSingleRepoConversion,
  type DaemonWorkspaceTypeConvertClient,
} from '../../lib/daemon-workspace-type-convert-route';
import { ScriptHookSettingsRefusedError } from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
import type { CoreWorkspaceHooksUpdateParams } from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type ResourceMetadata,
  type StandaloneProjectPreset,
} from '@canopy/desktop-shared/types';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import {
  createDaemonWorkspaceRepoRulesRoute,
  daemonWorkspaceRepoRulesRoute,
  DAEMON_WORKSPACE_REPO_RULES_PLATFORMS,
  registerDaemonWorkspaceRepoRulesRoute,
  type DaemonWorkspaceRepoRulesClient,
} from '../../lib/daemon-workspace-repo-rules-route';
import { composeWorktreeRepoRules } from '../../repo-rules/host';
import { registerIpcHandler } from '../../ipc/register';
import { registerRepoRulesHandlers } from '../../ipc/repo-rules';
import {
  createDaemonHookSettingsRoute,
  DAEMON_HOOK_SETTINGS_PLATFORMS,
  registerDaemonHookSettingsRoute,
  routeWorkspaceHooksUpdate,
  type DaemonHookSettingsClient,
  type DaemonHookSettingsRoute,
  type DaemonHookSettingsRouteOptions,
} from '../../lib/daemon-hook-settings-route';
import {
  createDaemonWorkspaceScriptsRoute,
  DAEMON_WORKSPACE_SCRIPTS_PLATFORMS,
  registerDaemonWorkspaceScriptsRoute,
  routeWorkspaceScriptsUpdate,
  type DaemonWorkspaceScriptsClient,
  type DaemonWorkspaceScriptsRoute,
  type DaemonWorkspaceScriptsRouteOptions,
} from '../../lib/daemon-workspace-scripts-route';
import {
  DAEMON_SPEECH_MODELS_PLATFORMS,
  createDaemonSpeechModelsRoute,
  registerDaemonSpeechModelsRoute,
  type DaemonSpeechModelsClient,
} from '../../voice/daemon-speech-models-route';
import { createCoreDictationAdapter } from '../core-dictation-adapter';
import { createCoreVoiceAdapter } from '../core-voice-adapter';
import {
  VOICE_DICTATION_PREFERENCE_KEYS,
  assertVoiceDictationPreferencesDaemonOwned,
  setVoiceDictationDaemonOwnershipOverrideForTests,
  updatePreferencesFileWithPrevious,
} from '../../lib/preferences-store';
import { isDaemonPreferencesWriter } from '@canopy/core-runtime/node/preferences/daemon-writer-row';
import {
  RELEASE_SPEECH_MODEL_BASE_URL,
  resolveSpeechModelBaseUrl,
} from '@canopy/core-runtime/node/dictation';
import { W5CommitRefusedError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { W5RevisionConflictError } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { CoreWorkspaceScriptsUpdateParams } from '@canopy/protocol/canopy-core';
import {
  createDaemonHookPauseRoute,
  DAEMON_HOOK_PAUSE_PLATFORMS,
  type DaemonHookPauseClient,
} from '../../lib/daemon-hook-pause-route';
import {
  createDaemonWorktreeSettingsRoute,
  DAEMON_WORKTREE_SETTINGS_PLATFORMS,
  registerDaemonWorktreeSettingsRoute,
  routeCoworkSettingsUpdate,
  routeWorkspaceRetentionUpdate,
  routeWorktreeMove,
  routeWorktreePipelineResultsMarkSeen,
  routeWorktreeUpdate,
  sendWorkspaceRetentionUpdate,
  sendWorktreePipelineResultsMarkSeen,
  WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
  type DaemonWorktreeSettingsClient,
  type RetentionRefusal,
} from '../../lib/daemon-worktree-settings-route';
import { WorkspaceRetentionRefusedError } from '../../lib/workspace-retention';
import { withArchivedWorkspaceOperationLock } from '../../lib/archived-containers';
import { acquireWorkspaceArchiveRetentionLease } from '../../services/split-lock-service';
import { createCoreWorkspaceGuardedAdapter } from '../core-workspace-guarded-adapter';
import {
  createDaemonOperationListRoute,
  registerDaemonOperationListRoute,
  routeOperationList,
  type DaemonOperationListClient,
  type DaemonOperationListRoute,
  type DaemonOperationListRouteOptions,
} from '../../lib/daemon-operation-list-route';
import { registerDesktopDaemonOperationListRoute } from '../electron-daemon-operation-access';
import type * as RuntimeAccess from '../desktop-runtime-access';
import {
  listPipelineExecutionControls,
  listPipelineExecutionInitiatedRuns,
} from '../../pipelines/pipeline-worker-dispatch';
import { PipelineTransientRetries } from '../../pipelines/transient-error-retry-scheduler';
import { CORE_PIPELINE_CONTROL_KIND } from '@canopy/core-runtime/node/pipeline';
import type * as DaemonAccess from '../electron-daemon-access';
import type * as DaemonHealth from '../electron-daemon-health';
import {
  daemonUnreachableReason,
  electronDaemonRefusal,
  isElectronDaemonRefusal,
  markUnreachable,
} from '../electron-daemon-connection';
import * as DaemonMcpCuratedRoute from '../../lib/daemon-mcp-curated-route';
import * as WebCoreCalls from '../../organization-capabilities/web-core-calls';
import * as WorkspacePersistence from '../../lib/workspace-persistence';
import * as WorkspacePluginDefaults from '../../lib/workspace-plugin-defaults';
import { registerRecommendedConnectorsHandlers } from '../../ipc/recommended-connectors';
import {
  CORE_INITIATED_WORK_RUN_KIND,
  OPERATION_GRANTS,
} from '@canopy/protocol/canopy-core';
import type * as Operations from '@canopy/core-runtime/node/operations';
import type {
  CoreOperationListParams,
  CoreOperationListResult,
} from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import { projectedWorkspaceGuardedCommands } from '../workspace-guarded-dispatch';
import {
  projectedWorkspaceMetadataCommands,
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
import { createDaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import { encodeStoredWorkspaceItemId } from '@canopy/core-runtime/node/workspace/workspace-item-ids';
import type {
  CanopyClientInstructionOptions,
  CanopyClientStreamFrame,
} from '@canopy/core-client';
import {
  CORE_WORKSPACE_ITEM_GRANTS,
  CORE_WORKSPACE_ITEM_INSTRUCTIONS,
  CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES,
  type CoreWorkspaceContextEvent,
  type CoreWorkspaceContextSetParams,
  type CoreWorkspaceContextSnapshot,
  type CoreWorkspaceContextSyncAccountParams,
  type CoreWorkspaceItem,
  type CoreWorkspaceItemDeleteParams,
  type CoreWorkspaceItemDeleteResult,
  type CoreWorkspaceItemGetParams,
  type CoreWorkspaceItemImportParams,
  type CoreWorkspaceItemImportResult,
  type CoreWorkspaceItemListParams,
  type CoreWorkspaceItemListResult,
  type CoreWorkspaceItemRollbackPromotedParams,
  type CoreWorkspaceItemRollbackPromotedResult,
  type CoreWorkspaceItemUpsertParams,
} from '@canopy/protocol/canopy-core';
import type { CoreWorkspaceItemScopeHost } from '@canopy/core-runtime/node/workspace/workspace-items';
import * as DaemonWorkspaceItemsRoute from '../daemon-workspace-items-route';
import {
  createDaemonWorkspaceItemsRoute,
  DAEMON_WORKSPACE_ITEMS_PLATFORMS,
  type DaemonWorkspaceItemsClient,
  type DaemonWorkspaceItemsSession,
  type DaemonWorkspaceItemsStreamHandle,
} from '../daemon-workspace-items-route';
import {
  importAttachmentsForIpc,
  type WorkspaceItemsDispatcher,
} from '../workspace-item-attachments-dispatch';
import {
  createWorkspaceContextService,
  WorkspaceContextError,
  type WorkspaceContextBroadcast,
} from '../../lib/workspace-context-service';
import { readWorkspaceContextSnapshotForIpc } from '../../ipc/workspace-context';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import * as CanopyCloudAccountStore from '../../lib/canopy-cloud-account-store';
import * as DesktopPaths from '../../lib/paths';
import * as HostedFeatures from '../../local-only/hosted-features';
import * as DaemonMcpAccountRoute from '../../lib/daemon-mcp-account-route';
import * as AccountMcpMainRoute from '../../mcp/account-mcp-main-route';
import * as WorktreeSettingsAccess from '../electron-daemon-worktree-settings-access';
import * as WorktreeUpdate from '../../lib/worktree-update';
import { onSidebarItemGroupsChanged } from '../../lib/sidebar-item-groups';
import { afterSave as worktreeSettingsAfterSave } from '../electron-daemon-worktree-settings-access';

/*
 * CAN-7523: the import's desktop half. Electron main sends it to the daemon
 * only over its owner connection, a refusal there is never applied in the
 * app instead, and Remote Control and Portal installs of a curated workflow
 * still go through main, which imports in process. Mike approved owner proof
 * as the import's grant as a stopgap until E1 (CAN-4729).
 */

jest.mock('../../ipc/register', () => ({ registerIpcHandler: jest.fn() }));

const NOT_OWNER = new Error('This app is not the daemon owner.');
jest.mock('../electron-daemon-owner', () => ({
  ...jest.requireActual<object>('../electron-daemon-owner'),
  isDaemonOwnerUnavailable: (error: unknown): boolean => error === NOT_OWNER,
}));

// CAN-9912: main's in-process repository boundary, observed. It runs the real
// command unless a test replaces it: Jest's W5 store is direct, and a direct
// write to a daemon-owned row is refused, where production commits it
// through the daemon's record port.
jest.mock('../../lib/workspace-repositories', () => {
  const actual = jest.requireActual<typeof WorkspaceRepositories>(
    '../../lib/workspace-repositories',
  );
  return {
    ...actual,
    addWorkspaceRepository: jest.fn(actual.addWorkspaceRepository),
    removeWorkspaceRepository: jest.fn(actual.removeWorkspaceRepository),
  };
});
const mockAddWorkspaceRepository = jest.requireMock<
  typeof WorkspaceRepositories
>('../../lib/workspace-repositories')
  .addWorkspaceRepository as jest.MockedFunction<
  typeof WorkspaceRepositories.addWorkspaceRepository
>;
const mockRemoveWorkspaceRepository = jest.requireMock<
  typeof WorkspaceRepositories
>('../../lib/workspace-repositories')
  .removeWorkspaceRepository as jest.MockedFunction<
  typeof WorkspaceRepositories.removeWorkspaceRepository
>;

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
    // Only the definitions route composes it, which main selects where the
    // daemon owns the definitions (CAN-7524).
    expect(mainSourcesImporting('daemon-pipeline-definition-import')).toEqual([
      'canopy-runtime/daemon-pipeline-definition-route.ts',
    ]);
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
        /** False: the daemon offers the hook save but no peer-only write. */
        peer?: boolean;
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
            overrides.offered !== false &&
            (name === 'core.workspace.hooks.update' ||
              (name === 'core.worktree.hooks.setPaused' &&
                overrides.peer !== false)),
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

    it('R1 selects macOS, Linux and Windows (CAN-9905)', () => {
      expect(DAEMON_HOOK_SETTINGS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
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

    it('R4 keeps the save in process on an unknown platform and while the daemon is latched, never opening a session', async () => {
      for (const overrides of [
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

    it("R5w sends on Windows as the spawned daemon's peer, and keeps the save in process before the send when attached but not spawned (CAN-9905)", async () => {
      const spawned = harness(() => Promise.resolve({}), {
        platform: 'win32',
        context: ORG,
      });
      await expect(spawned.run()).resolves.toBe(true);
      expect(spawned.instruction).toHaveBeenCalledTimes(1);
      // An attached desktop is no proven peer. The daemon still offers it the
      // hook save (core.workspace.write) but not the peer-only hook pause, and
      // would refuse the save after the send, so nothing is sent.
      const attached = harness(() => Promise.resolve({}), {
        platform: 'win32',
        peer: false,
      });
      await expect(attached.run()).resolves.toBe(false);
      expect(attached.instruction).not.toHaveBeenCalled();
      expect(attached.onFallback).not.toHaveBeenCalled();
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

    it('F4 every hook settings channel routes directly through the daemon-backed hooks service (CAN-9909)', () => {
      // project:save-hooks, workspace:save-hooks and workspace:save-repo-hooks
      // enforce assertWritableScope and route directly through the core.hookConfig.*
      // daemon service functions with no guardedCommands dual-path fallback.
      const source = readFileSync(
        join(__dirname, '../../ipc/hooks.ts'),
        'utf8',
      );
      for (const [channel, serviceFn] of [
        ['projectSaveHooks', 'saveProjectHooksFromService'],
        ['workspaceSaveHooks', 'saveWorkspaceHooksFromService'],
        ['workspaceSaveRepoHooks', 'saveWorkspaceRepoHooksFromService'],
      ] as const) {
        const at = source.indexOf(`IPC_CHANNELS.${channel},`);
        expect(at).toBeGreaterThan(-1);
        const handler = source.slice(
          at,
          source.indexOf('registerIpcHandler(', at),
        );
        expect(handler).toContain('runtime.resolveCaller(event)');
        expect(handler).toContain('assertWritableScope(');
        expect(handler).toContain(`${serviceFn}(request)`);
        expect(handler).not.toContain('guardedCommands(');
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

describe('workspace script saves on the daemon route (CAN-9912)', () => {
  /**
   * Electron main sends the local window's own script saves that reach
   * `updateWorkspaceScripts` to the daemon on every host. Workspace targets
   * already go to the daemon through `core.script.definition.*` (CAN-7973),
   * so this route carries the window's project-target saves. A daemon latched
   * or unreachable before the send, or one that doesn't offer the operation,
   * keeps the save in process; after the send nothing falls back. Refusals
   * keep the in-process boundary's types, so `core.script.*` codes survive,
   * and a sent save marks the manifest dirty in main's read cache.
   */
  const KEY = 'golden-scripts-key';
  interface ScriptsHarness {
    readonly run: () => Promise<boolean>;
    readonly instruction: jest.Mock<
      Promise<unknown>,
      [string, unknown, unknown]
    >;
    readonly session: jest.Mock;
    readonly onFallback: jest.Mock;
    readonly afterSend: jest.Mock;
    readonly connection: AbortController;
  }
  const PARAMS: CoreWorkspaceScriptsUpdateParams = {
    workspaceId: 'golden-ws',
    expectedRevision: 3,
    change: { kind: 'definition', name: 'build', value: 'make build' },
  };

  function harness(
    reply: () => Promise<unknown>,
    overrides: Partial<DaemonWorkspaceScriptsRouteOptions> & {
      offered?: boolean;
    } = {},
  ): ScriptsHarness {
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
          overrides.offered !== false &&
          name === 'core.workspace.scripts.update',
      },
    } as unknown as DaemonWorkspaceScriptsClient;
    const session = jest.fn<Promise<DaemonWorkspaceScriptsClient>, []>(() =>
      Promise.resolve(client),
    );
    const onFallback = jest.fn();
    const afterSend = jest.fn();
    const route = createDaemonWorkspaceScriptsRoute({
      platform: 'linux',
      session,
      unreachableReason: (error) =>
        error instanceof Error && error.message === 'unreachable'
          ? 'connection_lost'
          : null,
      onFallback,
      afterSend,
      ...overrides,
    });
    return {
      run: (): Promise<boolean> => route.run(PARAMS, KEY),
      instruction,
      session,
      onFallback,
      afterSend,
      connection,
    };
  }

  const refusedWith =
    (payload: ConstructorParameters<typeof CanopyClientError>[0]) =>
    (): Promise<unknown> =>
      Promise.reject(new CanopyClientError(payload));
  const caught = (pending: Promise<unknown>): Promise<unknown> =>
    pending.then(
      () => 'answered',
      (error: unknown) => error,
    );

  it('SC1 selects macOS, Linux and Windows, and sends the save once with its key', async () => {
    expect(DAEMON_WORKSPACE_SCRIPTS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    const h = harness(() => Promise.resolve({}));
    await expect(h.run()).resolves.toBe(true);
    expect(h.instruction.mock.calls).toEqual([
      [
        'core.workspace.scripts.update',
        PARAMS,
        { signal: h.connection.signal, metadata: { idempotencyKey: KEY } },
      ],
    ]);
    expect(h.afterSend.mock.calls).toEqual([['golden-ws']]);
  });

  it('SC2 keeps the save in process before the send: unknown platform, latched, unreachable or not offered', async () => {
    for (const overrides of [
      { platform: null },
      { reachable: (): boolean => false },
    ]) {
      const h = harness(() => Promise.resolve({}), overrides);
      await expect(h.run()).resolves.toBe(false);
      expect(h.session).not.toHaveBeenCalled();
    }
    const unreachable = harness(() => Promise.resolve({}), {
      session: () => Promise.reject(new Error('unreachable')),
    });
    await expect(unreachable.run()).resolves.toBe(false);
    expect(unreachable.onFallback.mock.calls).toEqual([['connection_lost']]);
    const notOffered = harness(() => Promise.resolve({}), { offered: false });
    await expect(notOffered.run()).resolves.toBe(false);
    expect(notOffered.instruction).not.toHaveBeenCalled();
    expect(notOffered.afterSend).not.toHaveBeenCalled();
  });

  it('SC3 refuses a lost answer as "may have completed" after one send, and still marks the manifest dirty', async () => {
    for (const reply of [
      (): Promise<unknown> => Promise.reject(new Error('socket closed')),
      refusedWith({
        kind: 'unavailable',
        message: 'lost',
        retry: { kind: 'same_idempotency_key' },
      }),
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
      expect(h.afterSend.mock.calls).toEqual([['golden-ws']]);
    }
  });

  it('SC4 types settings, revision and commit refusals as the in-process boundary does', async () => {
    const notFound = await caught(
      harness(
        refusedWith({
          kind: 'not_found',
          code: 'core.workspace.repositoryNotFound',
          message: 'Repo r not found in project golden-ws',
          details: { reason: 'not-found' },
          retry: { kind: 'never' },
        }),
      ).run(),
    );
    expect(notFound).toBeInstanceOf(ScriptHookSettingsRefusedError);
    expect(notFound).toMatchObject({ reason: 'not-found' });
    const conflict = await caught(
      harness(
        refusedWith({
          kind: 'conflict',
          code: 'core.workspace.revisionConflict',
          message: 'This was changed since it was read. Reload and try again.',
          details: { resource: 'manifest:golden-ws', expected: 3, actual: 4 },
          retry: { kind: 'after_refresh', resource: 'core.workspace.get' },
        }),
      ).run(),
    );
    expect(conflict).toBeInstanceOf(W5RevisionConflictError);
    for (const [code, kind, retry, reason, details] of [
      [
        'core.workspace.idempotencyKeyReused',
        'conflict',
        'never',
        'key-reused',
        undefined,
      ],
      [
        'core.workspace.outcomeExpired',
        'failed_precondition',
        'never',
        'outcome-expired',
        undefined,
      ],
      [
        'core.workspace.recoveryRequired',
        'failed_precondition',
        'never',
        'recovery-required',
        undefined,
      ],
      [
        'core.workspace.recoveryRequired',
        'failed_precondition',
        'never',
        'unapplied-change',
        { reason: 'unapplied-change' },
      ],
      [
        'core.workspace.requestInProgress',
        'unavailable',
        'same_idempotency_key',
        'in-progress',
        undefined,
      ],
    ] as const) {
      const refused = await caught(
        harness(
          refusedWith({
            kind,
            code,
            message: 'refused',
            ...(details && { details }),
            retry: { kind: retry },
          }),
        ).run(),
      );
      expect(refused).toBeInstanceOf(W5CommitRefusedError);
      expect(refused).toMatchObject({ reason });
    }
    await expect(
      caught(
        harness(
          refusedWith({
            kind: 'permission_denied',
            message: 'Not allowed.',
            retry: { kind: 'never' },
          }),
        ).run(),
      ),
    ).resolves.toMatchObject({ payload: { kind: 'permission_denied' } });
  });

  describe('only the local window takes the route', () => {
    let sent: unknown[];
    let unregister: () => void;
    const route: DaemonWorkspaceScriptsRoute = {
      run: (params, key) => {
        sent.push([params, key]);
        return Promise.resolve(true);
      },
    };
    beforeEach(() => {
      sent = [];
      unregister = registerDaemonWorkspaceScriptsRoute(route);
    });
    afterEach(() => unregister());

    const request = {
      workspaceId: 'golden-ws',
      change: { kind: 'definition' as const, name: 'build', value: 'make' },
      source: 'desktop' as const,
      idempotencyKey: KEY,
    };

    it("SC5 sends the window's own save with its key, and keeps every other caller, read-only and fence-reserved workspaces in process", async () => {
      const sender = new FakeSender(7);
      const local = localCaller(sender);
      await expect(routeWorkspaceScriptsUpdate(request, local)).resolves.toBe(
        true,
      );
      expect(sent).toEqual([
        [{ workspaceId: 'golden-ws', change: request.change }, KEY],
      ]);
      sent = [];
      for (const caller of [
        undefined,
        bridgeCaller(sender, 'controller'),
        { ...local, principalId: 'remote-device:controller' },
        { ...local, principalId: 'local-desktop-renderer:main' },
      ])
        await expect(
          routeWorkspaceScriptsUpdate(request, caller),
        ).resolves.toBe(false);
      await expect(
        routeWorkspaceScriptsUpdate(
          { ...request, workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID },
          local,
        ),
      ).resolves.toBe(false);
      expect(sent).toEqual([]);
    });
  });

  it('SC6 main registers the route with the metadata saves, drains it at quit, and marks the manifest dirty after a send', () => {
    const runtime = readFileSync(
      join(__dirname, '../desktop-runtime.ts'),
      'utf8',
    );
    expect(runtime).toContain('registerDesktopDaemonWorkspaceScriptsRoute(');
    expect(runtime).toContain('unregisterScriptsRoute();');
    const access = readFileSync(
      join(__dirname, '../electron-daemon-workspace-scripts-access.ts'),
      'utf8',
    );
    expect(access).toContain(
      "markDesktopW5ReadCacheDirty([{ kind: 'manifest', workspaceId }])",
    );
  });

  it('SC7 core.script.definition.upsert and core.script.definition.delete hand the caller to the route', () => {
    // A project target's upsert or delete is not sent as
    // core.script.definition.* (CAN-7973); its change reaches
    // updateWorkspaceScripts with the caller, which sends the window's own
    // change as core.workspace.scripts.update.
    const host = readFileSync(
      join(__dirname, '../../lib/script-definition-host.ts'),
      'utf8',
    );
    expect(host).toMatch(
      /await updateWorkspaceScripts\(\s*\{[\s\S]*?\},\s*caller,\s*\);/,
    );
    const boundary = readFileSync(
      join(__dirname, '../../lib/workspace-script-hook-settings.ts'),
      'utf8',
    );
    expect(boundary).toContain(
      'await routeWorkspaceScriptsUpdate(request, routeCaller)',
    );
  });
});

describe('peer-gated worktree writes on Windows (CAN-9905)', () => {
  /**
   * Since CAN-5771 D19 Windows main is the proven peer of the daemon it
   * spawned, so the hook pause and the worktree settings saves are selected
   * there too. A desktop that only attached is no peer: the daemon offers it
   * none of the peer-only writes (and offers the retention save, whose marker
   * it checks only after the send), so each stays in process before the send.
   */
  function client(offered: readonly string[]): {
    readonly session: () => Promise<
      DaemonHookPauseClient & DaemonWorktreeSettingsClient
    >;
    readonly instruction: jest.Mock;
  } {
    const instruction = jest.fn(() =>
      Promise.resolve({ changed: false, paused: true }),
    );
    const ops = new Set(offered);
    const value = {
      instruction,
      signal: new AbortController().signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' && ops.has(name),
      },
    } as unknown as DaemonHookPauseClient & DaemonWorktreeSettingsClient;
    return { session: () => Promise.resolve(value), instruction };
  }
  const unreachableReason = (): null => null;

  it('selects the hook pause and the worktree settings saves on every host', () => {
    expect(DAEMON_HOOK_PAUSE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(DAEMON_WORKTREE_SETTINGS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it('keeps a Windows hook pause in process before the send when attached but not spawned', async () => {
    const attached = client([]);
    const afterWrite = jest.fn(() => Promise.resolve());
    const route = createDaemonHookPauseRoute({
      platform: 'win32',
      session: attached.session,
      unreachableReason,
      afterWrite,
    });
    await expect(
      route.run({
        workspaceId: 'golden-ws',
        worktreeId: 'golden-wt',
        paused: true,
        _meta: { idempotencyKey: 'golden-key' },
      } as unknown as Parameters<typeof route.run>[0]),
    ).resolves.toBeUndefined();
    expect(attached.instruction).not.toHaveBeenCalled();
    expect(afterWrite).not.toHaveBeenCalled();
  });

  it.each<[string, readonly string[], boolean]>([
    [
      "sends a Windows retention save as the spawned daemon's peer",
      ['core.workspace.retention.update', 'core.worktree.update'],
      true,
    ],
    [
      'keeps a Windows retention save in process before the send when attached but not spawned',
      ['core.workspace.retention.update'],
      false,
    ],
  ])('%s', async (_label, offered, sends) => {
    const daemon = client(offered);
    const route = createDaemonWorktreeSettingsRoute({
      platform: 'win32',
      session: daemon.session,
      unreachableReason,
      readWorktreeRevision: () => Promise.resolve(null),
    });
    const call = jest.fn(() => Promise.resolve({ ok: true }));
    const prepare = jest.fn(() => call);
    const answer = await route.send(
      {
        operation: 'core.workspace.retention.update',
        workspaceId: 'golden-ws',
      },
      prepare,
    );
    expect(answer).toEqual(sends ? { result: { ok: true } } : null);
    expect(call).toHaveBeenCalledTimes(sends ? 1 : 0);
    expect(prepare).toHaveBeenCalledTimes(sends ? 1 : 0);
  });
});

describe("a sidebar save's createdAt guard and branch grouping's order on the worktree update route (CAN-9912)", () => {
  /*
   * core.worktree.update schema revision 2 carries `expectedCreatedAt` and
   * `worktreeOrder`, so the local window's save naming either (the
   * IPC_CHANNELS.projectsSave sidebar save, projects:save) is decided by
   * the daemon with its patch. It is sent only to a daemon advertising the
   * revision; an older one, and any caller but main's own windows (a Remote
   * Control bridge included), keep the in-process call.
   */
  const instruction = jest.fn<
    Promise<unknown>,
    [string, Record<string, unknown>, unknown]
  >(() => Promise.resolve({}));
  let revision: number | undefined = 2;
  let unregister: () => void = () => undefined;
  const window: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [],
  };
  const save = {
    workspaceId: 'golden-ws',
    worktreeId: 'golden-wt',
    patch: { pinned: true },
    expectedCreatedAt: '2026-12-12T00:00:00.000Z',
    worktreeOrder: ['golden-wt', 'golden-other'],
  };

  beforeEach(() => {
    instruction.mockClear();
    revision = 2;
    unregister = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'win32',
        session: () =>
          Promise.resolve({
            instruction,
            signal: new AbortController().signal,
            manifest: {
              has: (kind: string, name: string): boolean =>
                kind === 'operations' && name === 'core.worktree.update',
              schemaRevisions:
                revision === undefined
                  ? undefined
                  : new Map([['core.worktree.update', revision]]),
            },
          } as unknown as DaemonWorktreeSettingsClient),
        unreachableReason: () => null,
        readWorktreeRevision: () =>
          Promise.resolve({ status: 'eligible', revision: 7 } as never),
      }),
    );
  });
  afterEach(() => unregister());

  it('sends both fields with the patch and the row revision to a daemon advertising revision 2, on every host', async () => {
    await expect(routeWorktreeUpdate(save, window)).resolves.toBe(true);
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(instruction.mock.calls[0]?.[0]).toBe('core.worktree.update');
    expect(instruction.mock.calls[0]?.[1]).toMatchObject({
      scope: { workspaceId: 'golden-ws' },
      worktreeId: 'golden-wt',
      expectedRevision: 7,
      expectedCreatedAt: '2026-12-12T00:00:00.000Z',
      worktreeOrder: ['golden-wt', 'golden-other'],
      patch: { pinned: true },
    });
  });

  it('keeps the save in process on a daemon without the revision, and for any caller but a window', async () => {
    for (const advertised of [undefined, 1]) {
      revision = advertised;
      await expect(routeWorktreeUpdate(save, window)).resolves.toBe(false);
    }
    revision = 2;
    for (const caller of [
      undefined,
      { ...window, principalId: 'remote-device:golden' },
      { ...window, clientInstanceId: 'remote-bridge:golden' },
    ])
      await expect(routeWorktreeUpdate(save, caller)).resolves.toBe(false);
    expect(instruction).not.toHaveBeenCalled();
    // A plain save still goes, whatever the advertised revision.
    revision = undefined;
    await expect(
      routeWorktreeUpdate(
        {
          workspaceId: 'golden-ws',
          worktreeId: 'golden-wt',
          patch: {
            pinned: true,
          },
        },
        window,
      ),
    ).resolves.toBe(true);
  });

  it('keeps a branch grouping change in process on a revision-2 daemon, which would not reconcile the sidebar groups', async () => {
    for (const branchGroupingOverride of ['ungroup', 'group', null])
      await expect(
        routeWorktreeUpdate(
          { ...save, patch: { branchGroupingOverride } },
          window,
        ),
      ).resolves.toBe(false);
    expect(instruction).not.toHaveBeenCalled();
  });

  it('a routed list refusal preserves the project in a sidebar save, as an unreadable registry does in process', () => {
    const adapter = readFileSync(
      join(__dirname, '../../lib/sidebar-save-adapter.ts'),
      'utf8',
    );
    expect(adapter).toContain("error.reason === 'worktrees-unavailable'");
  });

  it('the guarded dispatch no longer keeps a save naming either field in process', () => {
    const dispatch = readFileSync(
      join(__dirname, '../workspace-guarded-dispatch.ts'),
      'utf8',
    );
    expect(dispatch).not.toContain(
      'request.expectedCreatedAt === undefined &&',
    );
    expect(dispatch).not.toContain('request.worktreeOrder === undefined &&');
  });
});

describe('branch grouping saves on the worktree update route, reconciled by the daemon (CAN-9912)', () => {
  /*
   * G1/G4: core.worktree.update schema revision 3 means the daemon
   * reconciles the sidebar group sidecar whenever a save changes a branch
   * stack (Ruling 14:12 Q1/Q4). The local window's grouping save
   * (worktree:set-branch-grouping, and projects:save's override half) goes
   * to such a daemon once, nothing runs in process, and main publishes the
   * sidebar groups change after it (Q5). A daemon advertising revision 2 or
   * less keeps the override in process.
   */
  const instruction = jest.fn<
    Promise<unknown>,
    [string, Record<string, unknown>, unknown]
  >(() => Promise.resolve({}));
  let revision = 3;
  let unregister: () => void = () => undefined;
  const window: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.workspace.write'],
  };
  const commands = (): ReturnType<typeof projectedWorkspaceGuardedCommands> =>
    projectedWorkspaceGuardedCommands({
      caller: window,
      dispatcher: { instruction: jest.fn(), query: jest.fn() } as never,
    });

  beforeEach(() => {
    instruction.mockClear();
    revision = 3;
    unregister = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'win32',
        session: () =>
          Promise.resolve({
            instruction,
            signal: new AbortController().signal,
            manifest: {
              has: (kind: string, name: string): boolean =>
                kind === 'operations' && name === 'core.worktree.update',
              schemaRevisions: new Map([['core.worktree.update', revision]]),
            },
          } as unknown as DaemonWorktreeSettingsClient),
        unreachableReason: () => null,
        readWorktreeRevision: () =>
          Promise.resolve({ status: 'eligible', revision: 4 } as never),
        afterSave: worktreeSettingsAfterSave,
      }),
    );
  });
  afterEach(() => unregister());

  it('G1 sends an ungroup with its order to a revision-3 daemon once, on every host, and runs nothing in process', async () => {
    const inProcess = jest.spyOn(WorktreeUpdate, 'updateWorktree');
    try {
      await commands().updateWorktree({
        workspaceId: 'golden-ws',
        worktreeId: 'golden-child',
        patch: { branchGroupingOverride: 'ungroup' },
        worktreeOrder: ['golden-base', 'golden-child'],
      });
      expect(inProcess).not.toHaveBeenCalled();
    } finally {
      inProcess.mockRestore();
    }
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(instruction.mock.calls[0]?.[0]).toBe('core.worktree.update');
    expect(instruction.mock.calls[0]?.[1]).toMatchObject({
      scope: { workspaceId: 'golden-ws' },
      worktreeId: 'golden-child',
      expectedRevision: 4,
      worktreeOrder: ['golden-base', 'golden-child'],
      patch: { branchGroupingOverride: 'ungroup' },
    });
    expect(DAEMON_WORKTREE_SETTINGS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it('G1 keeps the override in process on a daemon advertising revision 2 or less, and for any caller but a window', async () => {
    for (const advertised of [1, 2]) {
      revision = advertised;
      unregister();
      unregister = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'linux',
          session: () =>
            Promise.resolve({
              instruction,
              signal: new AbortController().signal,
              manifest: {
                has: (): boolean => true,
                schemaRevisions: new Map([
                  ['core.worktree.update', advertised],
                ]),
              },
            } as unknown as DaemonWorktreeSettingsClient),
          unreachableReason: () => null,
          readWorktreeRevision: () =>
            Promise.resolve({ status: 'eligible', revision: 4 } as never),
        }),
      );
      for (const branchGroupingOverride of ['ungroup', 'group', null])
        await expect(
          routeWorktreeUpdate(
            {
              workspaceId: 'golden-ws',
              worktreeId: 'golden-child',
              patch: { branchGroupingOverride },
            },
            window,
          ),
        ).resolves.toBe(false);
    }
    revision = 3;
    unregister();
    for (const caller of [
      undefined,
      { ...window, clientInstanceId: 'remote-bridge:golden' },
    ])
      await expect(
        routeWorktreeUpdate(
          {
            workspaceId: 'golden-ws',
            worktreeId: 'golden-child',
            patch: { branchGroupingOverride: 'ungroup' },
          },
          caller,
        ),
      ).resolves.toBe(false);
    expect(instruction).not.toHaveBeenCalled();
  });

  it("G4 sends projects:save's override-only patch (a clear) to the daemon, then publishes the workspace's sidebar groups change", async () => {
    const published: string[] = [];
    const stop = onSidebarItemGroupsChanged((workspaceId) =>
      published.push(workspaceId),
    );
    try {
      await commands().updateWorktree({
        workspaceId: 'golden-ws',
        worktreeId: 'golden-child',
        patch: { branchGroupingOverride: null },
      });
    } finally {
      stop();
    }
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(instruction.mock.calls[0]?.[1]).toMatchObject({
      patch: { branchGroupingOverride: null },
    });
    expect(published).toEqual(['golden-ws']);
    // The projects:save adapter still hands the override to this command.
    const adapter = readFileSync(
      join(__dirname, '../../lib/sidebar-save-adapter.ts'),
      'utf8',
    );
    expect(adapter).toContain(
      'patch.branchGroupingOverride = incoming.branchGroupingOverride ?? null;',
    );
    expect(adapter).toContain('await request.updateWorktree({');
  });

  it('G1 the route no longer keeps every branch grouping change in process: the :673 gate is gone', () => {
    const route = readFileSync(
      join(__dirname, '../../lib/daemon-worktree-settings-route.ts'),
      'utf8',
    );
    expect(route).not.toContain(
      'if (request.patch.branchGroupingOverride !== undefined) return false;',
    );
  });
});

describe("an organization project's repository removal stays on main's org sync (CAN-9912)", () => {
  /**
   * The window's repository removal reaches the daemon's hosted
   * `core.workspace.repository.remove` on macOS and Linux (CAN-9912). The
   * daemon refuses an organization-owned multi-repo project, whose removal
   * main's org sync must push to the organization, so main keeps that one
   * in process: the sync removes it there and updates the organization's
   * list. A Personal project's removal is still sent.
   */
  const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
  const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
  const WINDOW: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.workspace.write'],
  };

  let dataDir = '';
  let originalDataDir: string | undefined;
  let unregister: () => void = () => undefined;
  const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>();

  const manifestPath = (workspaceId: string): string =>
    join(dataDir, 'workspaces', workspaceId, 'workspace.json');
  const repoIds = (workspaceId: string): string[] =>
    (
      JSON.parse(readFileSync(manifestPath(workspaceId), 'utf8')) as {
        repos: { id: string }[];
      }
    ).repos.map(({ id }) => id);

  beforeEach(() => {
    instruction.mockReset();
    // As the daemon answers: it refuses an organization's multi-repo project's
    // repository changes, and decides its other metadata saves.
    instruction.mockImplementation((operation, params) =>
      (operation === 'core.workspace.repository.remove' ||
        operation === 'core.workspace.repository.add') &&
      (params as { workspaceId: string }).workspaceId === 'org-multi'
        ? Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message:
                "An organization project's repositories can't be changed this way yet.",
              details: { reason: 'organization-owned' },
              retry: { kind: 'never' },
            }),
          )
        : Promise.resolve(
            operation === 'core.workspace.repository.remove'
              ? { removed: { id: 'api', name: 'api', repoPath: '/repos/api' } }
              : operation === 'core.workspace.repository.add'
                ? { repository: { id: 'mobile', name: 'mobile' } }
                : {},
          ),
    );
    const parent = mkdtempSync(join(tmpdir(), 'can9912-org-remove-'));
    dataDir = join(parent, 'data');
    const root = join(dataDir, 'workspaces');
    const repos = [
      { id: 'api', name: 'api', repoPath: '/repos/api' },
      { id: 'web', name: 'web', repoPath: '/repos/web' },
    ];
    mkdirSync(join(root, 'org-multi'), { recursive: true });
    mkdirSync(join(root, 'personal-multi'), { recursive: true });
    writeFileSync(
      join(root, 'index.json'),
      JSON.stringify({
        version: 1,
        workspaces: ['org-multi', 'personal-multi'].map((id, order) => ({
          id,
          name: id,
          type: 'multi-repo',
          color: '#7C3AED',
          collapsed: false,
          order,
        })),
      }),
    );
    writeFileSync(
      manifestPath('org-multi'),
      JSON.stringify({
        version: 1,
        type: 'multi-repo',
        repos,
        owner: {
          type: 'organization',
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          instanceId: '33333333-3333-4333-8333-333333333333',
          bindingGeneration: 1,
        },
      }),
    );
    writeFileSync(
      manifestPath('personal-multi'),
      JSON.stringify({ version: 1, type: 'multi-repo', repos }),
    );
    originalDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = dataDir;
    const client = {
      instruction,
      signal: new AbortController().signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' &&
          (name === 'core.workspace.repository.add' ||
            name === 'core.workspace.repository.remove' ||
            name === 'core.workspace.update'),
      },
    } as unknown as DaemonWorkspaceMetadataClient;
    unregister = registerDaemonWorkspaceMetadataRoute(
      createDaemonWorkspaceMetadataRoute({
        platform: 'linux',
        session: () => Promise.resolve(client),
        unreachableReason: () => null,
      }),
    );
  });
  afterEach(() => {
    unregister();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    rmSync(join(dataDir, '..'), { recursive: true, force: true });
  });

  /** The window's commands; an in-process save runs its own projection. */
  const windowCommands = (): ReturnType<
    typeof projectedWorkspaceMetadataCommands
  > =>
    projectedWorkspaceMetadataCommands({
      caller: WINDOW,
      dispatcher: {
        instruction: jest.fn(async (operation: string): Promise<never> => {
          const projection = takeWorkspaceMetadataProjection(
            operation as 'core.workspace.repository.remove',
          );
          if (projection) await runWorkspaceMetadataProjection(projection);
          throw new WorkspaceMetadataProjectionAnswered();
        }),
        query: jest.fn(),
      } as never,
    });

  /**
   * `workspace:remove-repo` as main serves it: the org sync around the save,
   * handing the save its own decision. `readConfig` is the sync's read.
   */
  function removeRepo(
    workspaceId: string,
    updateRepositories: jest.Mock,
    revert: { removeRepo: jest.Mock; restoreRepo: jest.Mock },
    readConfig: typeof readWorkspaceConfig = readWorkspaceConfig,
  ): Promise<void> {
    const commands = windowCommands();
    const sync = createOrgMemberMultiRepoSync({
      readConfig,
      readRemoteUrl: (path) =>
        Promise.resolve(`https://github.com/acme/${basename(path)}.git`),
      catalog: {
        refresh: () =>
          Promise.resolve({ projects: [], stale: false, error: null } as never),
      },
      organizationName: () => 'Acme',
      updateRepositories,
      revert,
    });
    return sync.removeRepo(workspaceId, 'api', ({ organizationSynced }) =>
      commands.saveRepositoryRemoval({
        workspaceId,
        repoId: 'api',
        source: 'workspace_settings',
        organizationSynced,
      }),
    );
  }

  it("O1 removes an organization project's repository in process and updates the organization, sending nothing to the daemon", async () => {
    const updateRepositories = jest.fn(() => Promise.resolve('updated'));
    const revert = { removeRepo: jest.fn(), restoreRepo: jest.fn() };
    mockRemoveWorkspaceRepository.mockClear();
    mockRemoveWorkspaceRepository.mockImplementationOnce(() =>
      Promise.resolve({
        removed: { id: 'api', name: 'api', repoPath: '/repos/api' },
      }),
    );
    await expect(
      removeRepo('org-multi', updateRepositories, revert),
    ).resolves.toBeUndefined();
    expect(instruction).not.toHaveBeenCalled();
    // Main's in-process boundary decided it, inside the org sync.
    expect(mockRemoveWorkspaceRepository.mock.calls).toEqual([
      [
        {
          workspaceId: 'org-multi',
          repoId: 'api',
          source: 'workspace_settings',
        },
      ],
    ]);
    expect(updateRepositories.mock.calls).toEqual([[PROJECT_ID, []]]);
    expect(revert.removeRepo).not.toHaveBeenCalled();
    expect(revert.restoreRepo).not.toHaveBeenCalled();
  });

  it("O2 still sends a Personal project's removal to the daemon, once, writing nothing in process", async () => {
    const updateRepositories = jest.fn();
    mockRemoveWorkspaceRepository.mockClear();
    await removeRepo('personal-multi', updateRepositories, {
      removeRepo: jest.fn(),
      restoreRepo: jest.fn(),
    });
    expect(mockRemoveWorkspaceRepository).not.toHaveBeenCalled();
    expect(instruction.mock.calls).toHaveLength(1);
    expect(instruction.mock.calls[0]?.slice(0, 2)).toEqual([
      'core.workspace.repository.remove',
      { workspaceId: 'personal-multi', repoId: 'api' },
    ]);
    // The daemon decides it; this fake daemon wrote nothing.
    expect(repoIds('personal-multi')).toEqual(['api', 'web']);
    expect(updateRepositories).not.toHaveBeenCalled();
  });

  it("O4 follows the sync's own read: a project that became an organization's after it is refused by the daemon, nothing removed or pushed", async () => {
    // The sync read the project as Personal (no owner); it is the
    // organization's by the time the save runs, so the daemon decides it.
    const personalRead = async (
      workspaceId: string,
    ): ReturnType<typeof readWorkspaceConfig> => {
      const config = await readWorkspaceConfig(workspaceId);
      return { ...config, owner: undefined };
    };
    const updateRepositories = jest.fn();
    mockRemoveWorkspaceRepository.mockClear();
    await expect(
      removeRepo(
        'org-multi',
        updateRepositories,
        { removeRepo: jest.fn(), restoreRepo: jest.fn() },
        personalRead,
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { reason: 'organization-owned' },
      },
    });
    expect(instruction.mock.calls.map(([operation]) => operation)).toEqual([
      'core.workspace.repository.remove',
    ]);
    expect(mockRemoveWorkspaceRepository).not.toHaveBeenCalled();
    expect(updateRepositories).not.toHaveBeenCalled();
    expect(repoIds('org-multi')).toEqual(['api', 'web']);
  });

  it("O3 sends an organization project's other metadata saves to the daemon: only its repository changes are org-synced", async () => {
    await windowCommands().saveMetadata({
      workspaceId: 'org-multi',
      patch: { name: 'Renamed' },
      source: 'desktop_canopy_client',
    });
    expect(instruction.mock.calls.map(([operation]) => operation)).toEqual([
      'core.workspace.update',
    ]);
    expect(instruction.mock.calls[0]?.[1]).toMatchObject({
      workspaceId: 'org-multi',
      patch: { name: 'Renamed' },
    });
  });

  it("O5 routes Personal repository adds to the daemon with host-reserved path and same-key retry, keeps org-owned adds on main's org sync, and refuses host paths on main's in-process host", async () => {
    const updateRepositories = jest.fn(() =>
      Promise.resolve('updated' as const),
    );
    const revert = { removeRepo: jest.fn(), restoreRepo: jest.fn() };
    const sync = createOrgMemberMultiRepoSync({
      readConfig: readWorkspaceConfig,
      readRemoteUrl: () => Promise.resolve(null),
      catalog: {
        refresh: () =>
          Promise.resolve({ projects: [], stale: false, error: null } as never),
      },
      organizationName: () => 'Acme',
      updateRepositories,
      revert,
    });
    mockAddWorkspaceRepository.mockClear();
    mockAddWorkspaceRepository.mockImplementationOnce(() =>
      Promise.resolve({
        id: 'mobile',
        name: 'mobile',
        repoPath: '/repos/mobile',
        scriptActionsOperationId: 'op-1',
      }),
    );
    const orgAdded = await sync.addRepo(
      'org-multi',
      '/repos/mobile',
      ({ organizationSynced }) =>
        windowCommands().saveRepositoryAdd({
          workspaceId: 'org-multi',
          source: 'workspace_settings',
          repository: { repoPath: '/repos/mobile' },
          organizationSynced,
        }),
    );
    expect(orgAdded).toMatchObject({ id: 'mobile', repoPath: '/repos/mobile' });
    expect(instruction).not.toHaveBeenCalled();
    expect(mockAddWorkspaceRepository).toHaveBeenCalledTimes(1);

    mockAddWorkspaceRepository.mockClear();
    let scriptActionsOperationId: string | undefined;
    const personalAdded = await sync.addRepo(
      'personal-multi',
      '/repos/mobile',
      async ({ organizationSynced }) => {
        const added = await windowCommands().saveRepositoryAdd({
          workspaceId: 'personal-multi',
          source: 'workspace_settings',
          repository: { repoPath: '/repos/mobile' },
          organizationSynced,
        });
        scriptActionsOperationId = added.scriptActionsOperationId;
        return added;
      },
    );
    expect(personalAdded).toMatchObject({
      id: 'mobile',
      name: 'mobile',
      repoPath: '/repos/mobile',
    });
    expect(typeof scriptActionsOperationId).toBe('string');
    expect(mockAddWorkspaceRepository).not.toHaveBeenCalled();
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(instruction.mock.calls[0]?.[0]).toBe(
      'core.workspace.repository.add',
    );
    expect(instruction.mock.calls[0]?.[2]).toMatchObject({
      metadata: {
        repositorySelectionPath: '/repos/mobile',
      },
    });
    const firstAddMeta = (
      instruction.mock.calls[0]?.[2] as {
        metadata?: { idempotencyKey?: unknown };
      }
    )?.metadata;
    expect(typeof firstAddMeta?.idempotencyKey).toBe('string');

    // A lost reply after send refuses as unavailable with same_idempotency_key
    // (never falls back in process) and reuses the same key + selectionId on retry.
    instruction.mockRejectedValueOnce(new Error('socket closed'));
    await expect(
      windowCommands().saveRepositoryAdd({
        workspaceId: 'personal-multi',
        source: 'workspace_settings',
        repository: { repoPath: '/repos/retry-me' },
        organizationSynced: false,
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(mockAddWorkspaceRepository).not.toHaveBeenCalled();
    await windowCommands().saveRepositoryAdd({
      workspaceId: 'personal-multi',
      source: 'workspace_settings',
      repository: { repoPath: '/repos/retry-me' },
      organizationSynced: false,
    });
    const firstRetrySend = instruction.mock.calls[1];
    const secondRetrySend = instruction.mock.calls[2];
    expect(firstRetrySend?.[1]).toEqual(secondRetrySend?.[1]);
    expect(firstRetrySend?.[2]).toEqual(secondRetrySend?.[2]);

    // An uncertain add followed by a repository removal clears the retained
    // attempt so a later re-add mints a fresh key instead of replaying an old
    // receipt for a removed repository.
    instruction.mockRejectedValueOnce(new Error('socket closed'));
    await expect(
      windowCommands().saveRepositoryAdd({
        workspaceId: 'personal-multi',
        source: 'workspace_settings',
        repository: { repoPath: '/repos/readd-after-remove' },
        organizationSynced: false,
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    const callBeforeRemove = instruction.mock.calls[3];
    await windowCommands().saveRepositoryRemoval({
      workspaceId: 'personal-multi',
      repoId: 'mobile',
      source: 'workspace_settings',
      organizationSynced: false,
    });
    await windowCommands().saveRepositoryAdd({
      workspaceId: 'personal-multi',
      source: 'workspace_settings',
      repository: { repoPath: '/repos/readd-after-remove' },
      organizationSynced: false,
    });
    const callAfterRemove = instruction.mock.calls[5];
    expect(callAfterRemove?.[1]).not.toEqual(callBeforeRemove?.[1]);
    expect(callAfterRemove?.[2]).not.toEqual(callBeforeRemove?.[2]);

    // A definite refusal clears the attempt so a later add mints a new key,
    // and host-only source/oversized paths stay in process before send.
    instruction.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'already_exists',
        message: 'Repository already added to this project.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      windowCommands().saveRepositoryAdd({
        workspaceId: 'personal-multi',
        source: 'workspace_settings',
        repository: { repoPath: '/repos/definite-refusal' },
        organizationSynced: false,
      }),
    ).rejects.toMatchObject({ payload: { kind: 'already_exists' } });
    const refusedCall = instruction.mock.calls[6];
    await windowCommands().saveRepositoryAdd({
      workspaceId: 'personal-multi',
      source: 'workspace_settings',
      repository: { repoPath: '/repos/definite-refusal' },
      organizationSynced: false,
    });
    expect(instruction.mock.calls[7]?.[2]).not.toEqual(refusedCall?.[2]);

    mockAddWorkspaceRepository.mockClear();
    mockAddWorkspaceRepository.mockResolvedValueOnce({
      id: 'sourced',
      name: 'sourced',
      repoPath: '/repos/sourced',
    });
    await windowCommands().saveRepositoryAdd({
      workspaceId: 'personal-multi',
      source: 'workspace_settings',
      repository: { repoPath: '/repos/sourced', source: 'manifest' },
      organizationSynced: false,
    });
    expect(mockAddWorkspaceRepository).toHaveBeenCalledTimes(1);

    // On Windows (win32: true), a session that is not peer-proven (reopened
    // desktop attached to an already-running daemon without peer proof) stays
    // in process before send rather than hitting permission_denied.
    // Once a send has reached the daemon and failed uncertainly, a retry that
    // finds the daemon unreachable preserves its key and never falls back.
    let reachable = true;
    let peerProven = false;
    const winClient = {
      instruction,
      signal: new AbortController().signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' && name === 'core.workspace.repository.add',
      },
    } as unknown as DaemonWorkspaceMetadataClient;
    const unregisterWin = registerDaemonWorkspaceMetadataRoute(
      createDaemonWorkspaceMetadataRoute({
        platform: 'win32',
        reachable: () => reachable,
        isRepositoryAddPeerProven: () => peerProven,
        session: () => Promise.resolve(winClient),
        unreachableReason: () => null,
      }),
    );
    try {
      mockAddWorkspaceRepository.mockClear();
      mockAddWorkspaceRepository.mockResolvedValueOnce({
        id: 'attached-win',
        name: 'attached-win',
        repoPath: 'C:\\repos\\attached',
      });
      const beforeWinCalls = instruction.mock.calls.length;
      const attachedFallback = await windowCommands().saveRepositoryAdd({
        workspaceId: 'personal-multi',
        source: 'workspace_settings',
        repository: { repoPath: 'C:\\repos\\attached' },
        organizationSynced: false,
      });
      expect(attachedFallback.id).toBe('attached-win');
      expect(instruction.mock.calls.length).toBe(beforeWinCalls);
      expect(mockAddWorkspaceRepository).toHaveBeenCalledTimes(1);

      // Proven Windows peer routes to daemon; after an uncertain send, a retry
      // while unreachable refuses with same_idempotency_key (never falls back
      // in process) and keeps the exact key + selectionId for recovery.
      peerProven = true;
      mockAddWorkspaceRepository.mockClear();
      instruction.mockRejectedValueOnce(new Error('pipe broken'));
      await expect(
        windowCommands().saveRepositoryAdd({
          workspaceId: 'personal-multi',
          source: 'workspace_settings',
          repository: { repoPath: 'C:\\repos\\spawned' },
          organizationSynced: false,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      const winFirstCall = instruction.mock.calls[beforeWinCalls];
      reachable = false;
      await expect(
        windowCommands().saveRepositoryAdd({
          workspaceId: 'personal-multi',
          source: 'workspace_settings',
          repository: { repoPath: 'C:\\repos\\spawned' },
          organizationSynced: false,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(mockAddWorkspaceRepository).not.toHaveBeenCalled();
      expect(instruction.mock.calls.length).toBe(beforeWinCalls + 1);
      reachable = true;
      await windowCommands().saveRepositoryAdd({
        workspaceId: 'personal-multi',
        source: 'workspace_settings',
        repository: { repoPath: 'C:\\repos\\spawned' },
        organizationSynced: false,
      });
      const winRecoveryCall = instruction.mock.calls[beforeWinCalls + 1];
      expect(winRecoveryCall?.[1]).toEqual(winFirstCall?.[1]);
      expect(winRecoveryCall?.[2]).toEqual(winFirstCall?.[2]);
    } finally {
      unregisterWin();
    }

    // Main's in-process host refuses repositorySelectionPath from any caller.
    const { desktopWorkspaceMetadataHost } =
      await import('../../lib/workspace-metadata-host');
    await expect(
      desktopWorkspaceMetadataHost.addRepository(
        {
          workspaceId: 'personal-multi',
          repository: {
            selection: {
              kind: 'local_picker_selection',
              selectionId: 'sel-1',
            },
          },
          repositorySelectionPath: '/repos/mobile',
        },
        { caller: WINDOW, idempotencyKey: 'in-process-key' },
      ),
    ).rejects.toMatchObject({ reason: 'invalid-request' });
  });
});

describe('operation list reads on the daemon route (CAN-9238)', () => {
  /*
   * CAN-9238: on macOS and Linux, Electron main's transient-retry readers send
   * core.operation.list to the daemon on main's own peer session, which asks
   * only for the read grant. Windows, a latched daemon, a session found
   * unreachable before the send and a daemon that doesn't offer the operation
   * read in process. Once the query is sent, its failure is the answer: no
   * in-process retry. The route never sends any other core.operation.* call.
   */
  // The jest setup turns the compiled table off for every suite; this one
  // reads the real one, as production selects on it.
  const { DAEMON_OPERATION_LEDGER_PLATFORMS } = jest.requireActual<
    typeof Operations
  >('@canopy/core-runtime/node/operations');
  const PARAMS: CoreOperationListParams = {
    scope: { executionId: 'golden-execution' },
    kinds: ['golden-kind'],
    pageSize: 50,
  };
  const PAGE = {
    items: [],
    nextCursor: null,
    eventsCursor: { daemonEpoch: 'golden-ledger', sequence: 7 },
  } as unknown as CoreOperationListResult;

  interface Harness {
    readonly route: DaemonOperationListRoute;
    readonly query: jest.Mock;
    readonly instruction: jest.Mock;
    readonly openStream: jest.Mock;
    readonly session: jest.Mock;
    readonly onFallback: jest.Mock;
  }

  function harness(
    reply: () => Promise<unknown>,
    overrides: Partial<DaemonOperationListRouteOptions> & {
      offered?: boolean;
    } = {},
  ): Harness {
    const query = jest.fn(() => reply());
    const instruction = jest.fn();
    const openStream = jest.fn();
    const client = {
      query,
      instruction,
      openStream,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' &&
          name === 'core.operation.list' &&
          overrides.offered !== false,
      },
    } as unknown as DaemonOperationListClient;
    const session = jest.fn(() => Promise.resolve(client));
    const onFallback = jest.fn();
    const route = createDaemonOperationListRoute({
      platform: 'darwin',
      platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      session,
      unreachableReason: (error) =>
        error instanceof Error && error.message === 'unreachable'
          ? 'connection_lost'
          : null,
      onFallback,
      ...overrides,
    });
    return { route, query, instruction, openStream, session, onFallback };
  }

  it('L1 sends the list only on the ledger-owner platforms, Windows included (CAN-9905)', async () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      expect(DAEMON_OPERATION_LEDGER_PLATFORMS[platform]).toBe(true);
      const h = harness(() => Promise.resolve(PAGE), { platform });
      const answer = await h.route.list(PARAMS);
      expect(answer).toBe(PAGE);
      expect(h.query).toHaveBeenCalledTimes(1);
      // A platform the map turns off reads in process, with no daemon contact.
      const off = harness(() => Promise.resolve(PAGE), {
        platform,
        platforms: { ...DAEMON_OPERATION_LEDGER_PLATFORMS, [platform]: false },
      });
      expect(await off.route.list(PARAMS)).toBeNull();
      expect(off.session).not.toHaveBeenCalled();
    }
  });

  it('L1 reads in process before the send: latched, unreachable, or not offered', async () => {
    const latched = harness(() => Promise.resolve(PAGE), {
      reachable: () => false,
    });
    expect(await latched.route.list(PARAMS)).toBeNull();
    expect(latched.session).not.toHaveBeenCalled();

    const unreachable = harness(() => Promise.resolve(PAGE), {
      session: () => Promise.reject(new Error('unreachable')),
    });
    expect(await unreachable.route.list(PARAMS)).toBeNull();
    expect(unreachable.onFallback).toHaveBeenCalledTimes(1);
    expect(unreachable.onFallback).toHaveBeenCalledWith('connection_lost');

    const notOffered = harness(() => Promise.resolve(PAGE), { offered: false });
    expect(await notOffered.route.list(PARAMS)).toBeNull();
    expect(notOffered.query).not.toHaveBeenCalled();
  });

  it('L1 answers a failure after the send with the typed error and no in-process retry', async () => {
    const refusal = new CanopyClientError({
      kind: 'unavailable',
      message: 'golden refusal',
      retry: { kind: 'never' },
    } as never);
    const h = harness(() => Promise.reject(refusal));
    await expect(h.route.list(PARAMS)).rejects.toBe(refusal);
    expect(h.query).toHaveBeenCalledTimes(1);
    expect(h.onFallback).not.toHaveBeenCalled();

    const lost = harness(() => Promise.reject(new Error('unreachable')));
    await expect(lost.route.list(PARAMS)).rejects.toThrow('unreachable');
    expect(lost.onFallback).not.toHaveBeenCalled();
  });

  it('L2 sends the caller params unchanged and returns the page as the daemon gave it', async () => {
    const h = harness(() => Promise.resolve(PAGE));
    expect(await h.route.list(PARAMS)).toBe(PAGE);
    expect(h.query).toHaveBeenCalledWith(
      'core.operation.list',
      PARAMS,
      undefined,
    );
  });

  describe('the production route at the connections seam', () => {
    const recorded = {
      query: jest.fn<Promise<unknown>, [string, ...unknown[]]>(),
      instruction: jest.fn(),
      openStream: jest.fn(),
    };
    let offered = true;
    let reply: () => Promise<unknown> = () => Promise.resolve(PAGE);
    let attach: () => Promise<unknown> = () => Promise.resolve();
    const get = jest.fn(async () => {
      await attach();
      return {
        client: {
          ...recorded,
          manifest: {
            has: (kind: string, name: string): boolean =>
              kind === 'operations' &&
              name === 'core.operation.list' &&
              offered,
          },
        },
      };
    });
    const health = {
      setConsumerEnabled: jest.fn(),
      isLatched: (): boolean => false,
      noteFallback: jest.fn(),
    };
    const spies: jest.SpyInstance[] = [];
    let unregister: () => void = () => undefined;
    beforeEach(() => {
      offered = true;
      reply = (): Promise<unknown> => Promise.resolve(PAGE);
      attach = (): Promise<unknown> => Promise.resolve();
      recorded.query.mockImplementation(() => reply());
      const access = jest.requireActual<typeof DaemonAccess>(
        '../electron-daemon-access',
      );
      spies.push(
        jest
          .spyOn(access, 'getElectronDaemonConnections')
          .mockReturnValue({ get } as never),
        jest
          .spyOn(access, 'getElectronDaemonFilesContext')
          .mockResolvedValue({ authorityId: 'golden-authority' } as never),
        jest
          .spyOn(
            jest.requireActual<typeof DaemonHealth>(
              '../electron-daemon-health',
            ),
            'getElectronDaemonHealth',
          )
          .mockReturnValue(health as never),
      );
      unregister = registerDesktopDaemonOperationListRoute({
        platform: 'darwin',
        platforms: DAEMON_OPERATION_LEDGER_PLATFORMS,
      });
    });
    afterEach(() => {
      unregister();
      for (const spy of spies.splice(0)) spy.mockRestore();
      for (const mock of [
        get,
        recorded.query,
        recorded.instruction,
        recorded.openStream,
        health.setConsumerEnabled,
        health.noteFallback,
      ])
        mock.mockClear();
    });

    it('asks only for the read grant and sends nothing but the list, whatever the outcome', async () => {
      expect(await routeOperationList(PARAMS)).toBe(PAGE);

      reply = (): Promise<unknown> =>
        Promise.reject(new Error('golden refusal'));
      await expect(routeOperationList(PARAMS)).rejects.toThrow(
        'golden refusal',
      );

      offered = false;
      expect(await routeOperationList(PARAMS)).toBeNull();

      const gone = markUnreachable(new Error('gone'), 'connection_lost');
      attach = (): Promise<unknown> => Promise.reject(gone);
      expect(await routeOperationList(PARAMS)).toBeNull();
      expect(health.noteFallback).toHaveBeenCalledTimes(1);

      expect(get).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:operation-list',
          interfaceKind: 'desktop',
          grants: [OPERATION_GRANTS.read],
        }),
        expect.anything(),
      );
      expect(recorded.instruction).not.toHaveBeenCalled();
      expect(recorded.openStream).not.toHaveBeenCalled();
      expect(recorded.query).toHaveBeenCalledTimes(2);
      for (const call of recorded.query.mock.calls)
        expect(call[0]).toBe('core.operation.list');
    });
  });

  it("the transient-retry readers take the route's answer and read in process only when nothing was sent", async () => {
    const refusal = new Error('golden refusal');
    const IN_PROCESS = { ...PAGE, items: [] };
    const inProcess = jest.fn(() => Promise.resolve(IN_PROCESS));
    const runtime = jest
      .spyOn(
        jest.requireActual<typeof RuntimeAccess>('../desktop-runtime-access'),
        'getDesktopCanopyRuntime',
      )
      .mockReturnValue({ query: inProcess } as never);
    const through = async <T>(
      h: Harness,
      read: () => Promise<T>,
    ): Promise<T> => {
      const unregister = registerDaemonOperationListRoute(h.route);
      try {
        return await read();
      } finally {
        unregister();
      }
    };
    try {
      const sent = harness(() => Promise.resolve(PAGE));
      expect(
        await through(sent, () =>
          listPipelineExecutionInitiatedRuns('golden-execution'),
        ),
      ).toBe(PAGE.items);
      expect(sent.query).toHaveBeenCalledWith(
        'core.operation.list',
        {
          scope: { executionId: 'golden-execution' },
          kinds: [CORE_INITIATED_WORK_RUN_KIND],
          pageSize: 50,
        },
        undefined,
      );

      const refused = harness(() => Promise.reject(refusal));
      await expect(
        through(refused, () =>
          listPipelineExecutionControls('golden-execution'),
        ),
      ).rejects.toBe(refusal);
      expect(inProcess).not.toHaveBeenCalled();

      const notOffered = harness(() => Promise.resolve(PAGE), {
        offered: false,
      });
      expect(
        await through(notOffered, () =>
          listPipelineExecutionControls('golden-execution'),
        ),
      ).toBe(IN_PROCESS.items);
      expect(inProcess).toHaveBeenCalledTimes(1);
      expect(inProcess).toHaveBeenCalledWith(
        'core.operation.list',
        {
          scope: { executionId: 'golden-execution' },
          kinds: [CORE_PIPELINE_CONTROL_KIND],
          pageSize: 50,
        },
        {
          caller: expect.objectContaining({
            grants: [OPERATION_GRANTS.read],
          }) as unknown,
        },
      );
    } finally {
      runtime.mockRestore();
    }
  });

  it('a list failure in the startup re-arm skips that execution only and start stays quiet', async () => {
    const engine = {
      acceptOccurrence: jest.fn(),
      runAccepted: jest.fn(),
      cancelWhere: jest.fn(),
      liveRuns: jest.fn(() => []),
      registerResumer: jest.fn(),
      whenRecovered: jest.fn(() => Promise.resolve()),
      waitForRun: jest.fn(),
    };
    const paused = (id: string, reasonId: string): unknown => ({
      id,
      status: 'paused',
      status_reasons: [
        {
          id: reasonId,
          kind: 'provider_temporarily_unavailable',
          source: { job_id: 'golden-job', step_id: 'golden-step' },
        },
      ],
    });
    const listRetryRuns = jest.fn((executionId: string) =>
      executionId === 'golden-refused'
        ? Promise.reject(new Error('golden refusal'))
        : Promise.resolve([]),
    );
    const readPreferences = jest.fn(() =>
      Promise.resolve({ autoRetryTransientErrorsPipelines: false }),
    );
    const resume = jest.fn();
    const retries = new PipelineTransientRetries(engine as never);
    expect(() =>
      retries.start({
        resume,
        readPreferences: readPreferences as never,
        listRetryRuns,
        listExecutionControls: jest.fn(),
        readExecution: jest.fn(),
        listPausedExecutions: () =>
          Promise.resolve([
            paused('golden-refused', '00000000-0000-4000-8000-000000000001'),
            paused('golden-rearmed', '00000000-0000-4000-8000-000000000002'),
          ] as never),
        getWindow: () => null,
      }),
    ).not.toThrow();
    await retries.whenRecovered();
    expect(listRetryRuns.mock.calls).toEqual([
      ['golden-refused'],
      ['golden-rearmed'],
    ]);
    // Only the second execution reaches its retry schedule.
    expect(readPreferences).toHaveBeenCalledTimes(1);
    expect(engine.acceptOccurrence).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('main registers the operation list route before it starts the transient retries', () => {
    const source = readFileSync(
      path.join(__dirname, '..', '..', 'index.ts'),
      'utf8',
    );
    const register = source.indexOf(
      'registerDesktopDaemonOperationListRoute();',
    );
    const start = source.indexOf('startPipelineTransientRetries(');
    expect(register).toBeGreaterThan(-1);
    expect(
      source.indexOf(
        'registerDesktopDaemonOperationListRoute();',
        register + 1,
      ),
    ).toBe(-1);
    expect(start).toBeGreaterThan(register);
  });

  it('the route and its session name no core.operation.* call but the list', () => {
    const root = path.join(__dirname, '..', '..');
    const sources = [
      path.join(root, 'lib', 'daemon-operation-list-route.ts'),
      path.join(root, 'canopy-runtime', 'electron-daemon-operation-access.ts'),
    ];
    const named = sources.map((file) => [
      ...new Set(
        readFileSync(file, 'utf8').match(/core\.operation\.[A-Za-z]+/g),
      ),
    ]);
    expect(named[0]).toEqual(['core.operation.list']);
    expect(
      Object.keys(
        jest.requireActual<Record<string, unknown>>(
          '../electron-daemon-operation-access',
        ),
      ),
    ).toEqual(['registerDesktopDaemonOperationListRoute']);
    for (const names of named)
      for (const name of names) expect(name).toBe('core.operation.list');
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

import type * as C7524RIStoreModule from '@canopy/execution-engine/pipelines/store';
import type * as C7524RIDispatchModule from '../pipeline-definition-dispatch';
import type * as C7524RIRoutedImportModule from '../../pipelines/installed-definition-writes';
import type * as C7524RIPendingOwnersModule from '../../pipelines/daemon-definition-pending-owners';
import type * as C7524CoreClient from '@canopy/core-client';
import type * as C7524CoreRuntimeNodePipeline from '@canopy/core-runtime/node/pipeline';
import type * as C7524ExecutionEnginePipelinesParsePipeline from '@canopy/execution-engine/pipelines/parse-pipeline';
import type * as C7524DaemonOwnerIdentity from '../daemon-owner-identity';
import type * as C7524ExecutionEngineTypesPipeline from '@canopy/execution-engine/types/pipeline';
import type * as C7524ProtocolCanopyCore from '@canopy/protocol/canopy-core';
import type * as C7524PipelineDefinitionDispatch from '../pipeline-definition-dispatch';
describe('the owner-only import goldens for main (CAN-7524)', () => {
  describe('remote installs where the daemon owns the definitions, from their golden (CAN-7524)', () => {
    const { CanopyClientError } = jest.requireActual<typeof C7524CoreClient>(
      '@canopy/core-client',
    );
    const { pipelineDefinitionOwnerKey } = jest.requireActual<
      typeof C7524CoreRuntimeNodePipeline
    >('@canopy/core-runtime/node/pipeline');
    const { parsePipelineText } = jest.requireActual<
      typeof C7524ExecutionEnginePipelinesParsePipeline
    >('@canopy/execution-engine/pipelines/parse-pipeline');
    type DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID =
      typeof C7524DaemonOwnerIdentity.DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID;
    const { DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID } = jest.requireActual<
      typeof C7524DaemonOwnerIdentity
    >('../daemon-owner-identity');
    type Pipeline = C7524ExecutionEngineTypesPipeline.Pipeline;
    type PipelineDefinition = C7524ProtocolCanopyCore.PipelineDefinition;
    type PipelineDefinitionImportParams =
      C7524ProtocolCanopyCore.PipelineDefinitionImportParams;
    type PipelineDefinitionImportResult =
      C7524ProtocolCanopyCore.PipelineDefinitionImportResult;
    type PipelineDefinitionWriteOperation =
      C7524PipelineDefinitionDispatch.PipelineDefinitionWriteOperation;
    type PipelineDefinitionWriteRoute =
      C7524PipelineDefinitionDispatch.PipelineDefinitionWriteRoute;

    /** The modules this block stands in for, registered for its cases only. */
    beforeEach(() => {
      jest.doMock('../desktop-runtime-access', () => ({
        getDesktopCanopyRuntime: (): unknown => mockRuntime,
      }));
      jest.doMock('../../pipelines/pipeline-service', () => ({
        getStoredPipelineBySource: (): unknown => ({ success: false }),
      }));
      jest.doMock('../../pipelines/pipeline-definition-presentation', () => ({
        withPipelinePresentation: <T>(run: (presentation: unknown) => T): T =>
          run({}),
      }));
      jest.doMock('../../pipelines/pipeline-enablement-commit', () => ({
        withPipelineEnablementCommit: async (
          run: () => Promise<void>,
        ): Promise<undefined> => {
          await run();
          return undefined;
        },
      }));
      jest.doMock('../../pipelines/pipeline-local-metadata-store', () => ({
        readPipelineLocalMetadata: (): unknown => ({}),
      }));
      jest.doMock('../../pipelines/pipeline-install-intents', () => ({
        ...jest.requireActual<object>(
          '../../pipelines/pipeline-install-intents',
        ),
        whenPipelineInstallsRecovered: (): Promise<void> =>
          mockInstallsRecovered(),
      }));
      jest.doMock('@canopy/execution-engine/pipelines/store', () => ({
        ...jest.requireActual<typeof C7524RIStoreModule>(
          '@canopy/execution-engine/pipelines/store',
        ),
        writeStoredPipeline: (...args: unknown[]): unknown =>
          mockWriteStoredPipeline(...args),
        saveStoredPipeline: (...args: unknown[]): unknown =>
          mockSaveStoredPipeline(...args),
      }));
    });
    afterEach(() => {
      jest.dontMock('../desktop-runtime-access');
      jest.dontMock('../../pipelines/pipeline-service');
      jest.dontMock('../../pipelines/pipeline-definition-presentation');
      jest.dontMock('../../pipelines/pipeline-enablement-commit');
      jest.dontMock('../../pipelines/pipeline-local-metadata-store');
      jest.dontMock('../../pipelines/pipeline-install-intents');
      jest.dontMock('@canopy/execution-engine/pipelines/store');
    });

    interface KeyedParams {
      readonly _meta?: { readonly idempotencyKey?: string };
    }
    let mockRuntime: { instruction: jest.Mock };
    let mockInstallsRecovered: () => Promise<void> = () => Promise.resolve();
    const mockWriteStoredPipeline = jest.fn();
    const mockSaveStoredPipeline = jest.fn();

    /*
     * CAN-7524: where the daemon owns the pipeline definitions, main still reads
     * a remote and prepares its package, since only main can, but never writes
     * a definition itself. importRemotePipeline first waits for a daemon that
     * accepts a prepared import and fails typed, before main's core runs, when
     * there is none. Main's core then orchestrates the install, and its one
     * definition write goes to the daemon as the import, carrying what main
     * read in `prepared` under the import's key. With no route, the install's
     * write is the store's own save, as before.
     */

    type Dispatch = typeof C7524RIDispatchModule;
    let importRemotePipeline: Dispatch['importRemotePipeline'];
    let writeInstalledDefinition: Dispatch['writeInstalledDefinition'];
    let setPipelineDefinitionRouteProvider: Dispatch['setPipelineDefinitionRouteProvider'];
    let noteRoutedRemoteImportRead: (typeof C7524RIRoutedImportModule)['noteRoutedRemoteImportRead'];
    let pendingOwners: typeof C7524RIPendingOwnersModule;

    const RAW = [
      'name: Release',
      'on: dispatch',
      'jobs:',
      '  main:',
      '    steps:',
      '      - id: note',
      '        run: echo release',
      '',
    ].join('\n');
    // The content the raw document parses to, as an install sends both; main
    // refuses a save whose raw bytes and content differ.
    const PIPELINE: Pipeline = parsePipelineText(RAW);
    const VERSION = 'definition_only:v1';
    const SHARE = 'public-share:share-1';
    const CONTAINER_ID = '3f2a9c1e-7b4d-4e8a-9c6f-1d2e3f4a5b6c';
    const INPUT = {
      name: 'Release',
      description: 'Ships it',
      icon: 'rocket',
      content: PIPELINE,
      rawContent: RAW,
    };

    function definition(definitionId: string): PipelineDefinition {
      return {
        definitionId,
        name: 'Release',
        description: 'Ships it',
        icon: 'rocket',
        revision: 1,
        createdAt: null,
        updatedAt: null,
        triggerTypes: ['dispatch'],
        executionScopes: [],
        document: RAW,
      } as unknown as PipelineDefinition;
    }

    function imported(definitionId: string): PipelineDefinitionImportResult {
      return {
        definition: definition(definitionId),
        remoteDefinitionId: SHARE,
        remoteVersion: VERSION,
      };
    }

    interface FakeRoute extends PipelineDefinitionWriteRoute {
      import: jest.MockedFunction<PipelineDefinitionWriteRoute['import']>;
      upsert: jest.MockedFunction<PipelineDefinitionWriteRoute['upsert']>;
      preparedImports: jest.Mock;
    }

    function fakeRoute(
      served: readonly PipelineDefinitionWriteOperation[] = ['import'],
    ): FakeRoute {
      return {
        serves: (operation) => served.includes(operation),
        clientInstanceId: 'owner-client',
        upsert: jest.fn(),
        delete: jest.fn(),
        duplicate: jest.fn(),
        setEnabled: jest.fn(),
        import: jest.fn(),
        preparedImports: jest.fn(() => Promise.resolve()),
      };
    }

    let runtimeKey: string | undefined;

    /** Main's core import, as the share install runs it: read, then write. */
    function mainCoreImports(
      write: () => ReturnType<Dispatch['writeInstalledDefinition']>,
    ): void {
      mockRuntime.instruction.mockImplementation(
        async (
          _operation: string,
          params: PipelineDefinitionImportParams,
        ): Promise<PipelineDefinitionImportResult> => {
          runtimeKey = keyOf(params);
          noteRoutedRemoteImportRead({
            remoteVersion: VERSION,
            installTarget: null,
          });
          const saved = await write();
          if (!saved.success || !saved.data) throw new Error('not saved');
          return {
            ...imported(saved.data.id),
            remoteDefinitionId: params.remoteDefinitionId,
          };
        },
      );
    }

    const share = {
      remoteDefinitionId: SHARE,
      expectedRemoteVersion: VERSION,
      nameOverride: null,
    };

    function keyOf(params: KeyedParams): string {
      const key = params._meta?.idempotencyKey;
      if (key === undefined) throw new Error('The write carries no key.');
      return key;
    }

    beforeEach(async () => {
      mockInstallsRecovered = (): Promise<void> => Promise.resolve();
      mockRuntime = { instruction: jest.fn() };
      runtimeKey = undefined;
      mockWriteStoredPipeline.mockReset();
      mockSaveStoredPipeline.mockReset();
      await jest.isolateModulesAsync(async () => {
        ({
          importRemotePipeline,
          writeInstalledDefinition,
          setPipelineDefinitionRouteProvider,
        } = await import('../pipeline-definition-dispatch'));
        ({ noteRoutedRemoteImportRead } =
          await import('../../pipelines/installed-definition-writes'));
        pendingOwners =
          await import('../../pipelines/daemon-definition-pending-owners');
      });
    });

    describe('remote installs where the daemon owns the definitions (CAN-7524)', () => {
      it('sends the install’s one definition write as the import, with what main read, under the import’s key', async () => {
        const route = fakeRoute();
        setPipelineDefinitionRouteProvider(() => route);
        route.import.mockResolvedValue(imported('chosen-1'));
        mainCoreImports(() =>
          writeInstalledDefinition(INPUT, { id: 'chosen-1' }),
        );

        await expect(importRemotePipeline(share)).resolves.toMatchObject({
          id: 'chosen-1',
        });

        expect(route.preparedImports).toHaveBeenCalledTimes(1);
        expect(route.import).toHaveBeenCalledTimes(1);
        const [params] = route.import.mock.calls[0] ?? [];
        expect(params).toMatchObject({
          remoteDefinitionId: SHARE,
          expectedRemoteVersion: VERSION,
          prepared: {
            document: {
              name: 'Release',
              description: 'Ships it',
              icon: 'rocket',
              format: 'yaml',
              text: RAW,
            },
            remoteVersion: VERSION,
            installTarget: null,
            createId: 'chosen-1',
          },
        });
        expect(params).not.toHaveProperty('definitionId');
        expect(keyOf(params as KeyedParams)).toBe(runtimeKey);
        expect(mockSaveStoredPipeline).not.toHaveBeenCalled();
        expect(mockWriteStoredPipeline).not.toHaveBeenCalled();
      });

      it('sends nothing until main has recovered the installs an exit interrupted (CAN-7524)', async () => {
        const route = fakeRoute();
        setPipelineDefinitionRouteProvider(() => route);
        route.import.mockResolvedValue(imported('chosen-1'));
        mainCoreImports(() =>
          writeInstalledDefinition(INPUT, { id: 'chosen-1' }),
        );
        let recovered: () => void = () => undefined;
        mockInstallsRecovered = (): Promise<void> =>
          new Promise<void>((resolve) => {
            recovered = resolve;
          });

        const installing = importRemotePipeline(share);
        await new Promise((resolve) => setImmediate(resolve));
        expect(route.preparedImports).not.toHaveBeenCalled();
        expect(mockRuntime.instruction).not.toHaveBeenCalled();
        expect(route.import).not.toHaveBeenCalled();

        recovered();
        await expect(installing).resolves.toMatchObject({ id: 'chosen-1' });
        expect(route.import).toHaveBeenCalledTimes(1);
      });

      it('replaces the copy an install updates, naming it rather than a new id', async () => {
        const route = fakeRoute();
        setPipelineDefinitionRouteProvider(() => route);
        route.import.mockResolvedValue(imported('earlier-1'));
        mainCoreImports(() =>
          writeInstalledDefinition({ ...INPUT, id: 'earlier-1' }),
        );

        await importRemotePipeline(share);

        const [params] = route.import.mock.calls[0] ?? [];
        expect(params).toMatchObject({ definitionId: 'earlier-1' });
        expect(params?.prepared).not.toHaveProperty('createId');
        expect(mockSaveStoredPipeline).not.toHaveBeenCalled();
      });

      // The import rides the owner session, so the daemon derives the key its
      // owner effect asks about from the owner client's instance.
      it('registers the import’s owner under the client instance the import is sent on', async () => {
        const route = {
          ...fakeRoute(),
          clientInstanceId: 'electron-main:pipeline-definitions',
          importClientInstanceId: DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
        };
        setPipelineDefinitionRouteProvider(() => route);
        route.import.mockImplementation((params) => {
          // The import's ownerRequired beforeCommit effect, as main answers it.
          const ownerKey = pipelineDefinitionOwnerKey(
            DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
            keyOf(params),
          );
          if (
            pendingOwners.pendingDefinitionOwner(ownerKey) === undefined &&
            !pendingOwners.isOwnerlessDefinitionWrite(ownerKey)
          )
            return Promise.reject(
              new Error(
                'The owner effect found no registration for the import.',
              ),
            );
          return Promise.resolve(imported('chosen-1'));
        });
        mainCoreImports(() =>
          writeInstalledDefinition(INPUT, { id: 'chosen-1' }),
        );

        await expect(importRemotePipeline(share)).resolves.toMatchObject({
          id: 'chosen-1',
        });
        expect(route.import).toHaveBeenCalledTimes(1);
      });

      // A write sent on the definitions session is keyed by that session, never
      // by the owner session the import rides.
      it('does not match an owner-session key for a write sent on the definitions session', async () => {
        const route = {
          ...fakeRoute(['import', 'upsert']),
          clientInstanceId: 'electron-main:pipeline-definitions',
          importClientInstanceId: DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
        };
        setPipelineDefinitionRouteProvider(() => route);
        const seen: { definitions: boolean; owner: boolean }[] = [];
        route.upsert.mockImplementation((params) => {
          const key = keyOf(params);
          const registered = (clientInstanceId: string): boolean => {
            const ownerKey = pipelineDefinitionOwnerKey(clientInstanceId, key);
            return (
              pendingOwners.pendingDefinitionOwner(ownerKey) !== undefined ||
              pendingOwners.isOwnerlessDefinitionWrite(ownerKey)
            );
          };
          seen.push({
            definitions: registered('electron-main:pipeline-definitions'),
            owner: registered(DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID),
          });
          return Promise.resolve({ definition: definition(CONTAINER_ID) });
        });

        await expect(
          writeInstalledDefinition(INPUT, { id: CONTAINER_ID }),
        ).resolves.toMatchObject({ success: true });
        expect(seen).toEqual([{ definitions: true, owner: false }]);
      });

      it('resends a lost reply under the same key', async () => {
        const route = fakeRoute();
        setPipelineDefinitionRouteProvider(() => route);
        route.import
          .mockRejectedValueOnce(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'The daemon connection closed before the reply.',
              retry: { kind: 'same_idempotency_key' },
            }),
          )
          .mockResolvedValueOnce(imported('chosen-1'));
        mainCoreImports(() =>
          writeInstalledDefinition(INPUT, { id: 'chosen-1' }),
        );

        await importRemotePipeline(share);

        expect(route.import).toHaveBeenCalledTimes(2);
        const [first, second] = route.import.mock.calls.map(
          ([params]) => params as KeyedParams,
        );
        expect(keyOf(first ?? {})).toBe(keyOf(second ?? {}));
      });

      it('fails typed before main reads or stages anything when the daemon cannot take a prepared import', async () => {
        const route = fakeRoute();
        setPipelineDefinitionRouteProvider(() => route);
        const updating = new CanopyClientError({
          kind: 'unavailable',
          code: 'core.pipeline.targetUnavailable',
          message: 'The background service is still updating.',
          retry: { kind: 'same_idempotency_key' },
        });
        route.preparedImports.mockRejectedValue(updating);

        await expect(importRemotePipeline(share)).rejects.toBe(updating);

        expect(mockRuntime.instruction).not.toHaveBeenCalled();
        expect(route.import).not.toHaveBeenCalled();
        expect(mockSaveStoredPipeline).not.toHaveBeenCalled();
      });

      it('refuses typed on a route that takes no prepared import, never running the import in process', async () => {
        const route: PipelineDefinitionWriteRoute = {
          ...fakeRoute(),
          preparedImports: undefined,
        };
        setPipelineDefinitionRouteProvider(() => route);

        await expect(importRemotePipeline(share)).rejects.toMatchObject({
          code: 'core.pipeline.sourceUnavailable',
        });
        expect(mockRuntime.instruction).not.toHaveBeenCalled();
      });

      it('refuses an install write outside an import, sending and saving nothing', async () => {
        const route = fakeRoute();
        setPipelineDefinitionRouteProvider(() => route);

        await expect(
          writeInstalledDefinition(INPUT, { id: 'chosen-1' }),
        ).rejects.toMatchObject({ code: 'core.pipeline.sourceUnavailable' });
        expect(route.import).not.toHaveBeenCalled();
        expect(mockSaveStoredPipeline).not.toHaveBeenCalled();
      });

      it('sends a container’s create outside an import as a keyed upsert under the id its records hold', async () => {
        const route = fakeRoute(['import', 'upsert']);
        setPipelineDefinitionRouteProvider(() => route);
        route.upsert.mockResolvedValue({
          definition: definition(CONTAINER_ID),
        });

        await expect(
          writeInstalledDefinition(INPUT, { id: CONTAINER_ID }),
        ).resolves.toMatchObject({ success: true, data: { id: CONTAINER_ID } });

        expect(route.upsert).toHaveBeenCalledTimes(1);
        const [params] = route.upsert.mock.calls[0] ?? [];
        expect(params).toMatchObject({
          definitionId: null,
          createId: CONTAINER_ID,
          document: RAW,
        });
        expect(route.import).not.toHaveBeenCalled();
        expect(mockRuntime.instruction).not.toHaveBeenCalled();
        expect(mockSaveStoredPipeline).not.toHaveBeenCalled();
      });

      it('is the store’s own save with no route, as before', async () => {
        const saved = { success: true, data: { id: 'chosen-1', revision: 1 } };
        mockSaveStoredPipeline.mockReturnValue(saved);

        await expect(
          writeInstalledDefinition(INPUT, { id: 'chosen-1' }),
        ).resolves.toBe(saved);
        expect(mockSaveStoredPipeline).toHaveBeenCalledWith(INPUT, {
          id: 'chosen-1',
        });
      });
    });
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

describe('owner receipts in process (CAN-7524 with CAN-8244)', () => {
  const UPSERT = 'core.pipeline.definition.upsert';
  const key = pipelineDefinitionReplayKey(
    PIPELINE_DEFINITION_DESKTOP_CALLER,
    'draft',
  );
  const receipt = {
    kind: 'definition',
    definitionId: 'draft-definition',
    revision: 1,
    checksum: 'draft-checksum',
    enabled: true,
  } as const;
  /** Record, read and unpin a receipt on a fresh in-process dispatcher. */
  const receiptCalls = async (
    caller: CanopyCallerDescriptor,
  ): Promise<unknown[]> => {
    const handlers = createCorePipelineDefinitionHandlers({
      authorityId: PIPELINE_DEFINITION_DESKTOP_CALLER.authorityId ?? '',
      load: () => Promise.reject(new Error('No write runs here.')),
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
        instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: { ...handlers, streams: {} },
    });
    const meta = { _meta: { idempotencyKey: 'k' } };
    const options = { caller, metadata: { idempotencyKey: 'k' } };
    // Each settles on its own, whatever the one before answered.
    const settle = (call: Promise<unknown>): Promise<unknown> =>
      call.catch((error: unknown) => error);
    return [
      await settle(
        dispatcher.instruction(
          'core.pipeline.definition.receipt.recordRecovered',
          {
            operation: UPSERT,
            key,
            fingerprint: 'f'.repeat(64),
            receipt,
            pinnedUntilPromoted: true,
            ...meta,
          },
          options,
        ),
      ),
      await settle(
        dispatcher.query(
          'core.pipeline.definition.receipt.get',
          { operation: UPSERT, key },
          { caller },
        ),
      ),
      await settle(
        dispatcher.instruction(
          'core.pipeline.definition.receipt.unpin',
          { operation: UPSERT, key, ...meta },
          options,
        ),
      ),
    ];
  };

  it("lets main's desktop caller keep receipts, and refuses agents, Remote Control, windows and the CLI", async () => {
    expect(PIPELINE_DEFINITION_DESKTOP_CALLER.grants).toContain(
      PIPELINE_GRANTS.ownerImport,
    );
    expect(await receiptCalls(PIPELINE_DEFINITION_DESKTOP_CALLER)).toEqual([
      {},
      { status: 'found', fingerprint: 'f'.repeat(64), receipt },
      { unpinned: true },
    ]);
    const window: CanopyCallerDescriptor = {
      ...PIPELINE_DEFINITION_DESKTOP_CALLER,
      principalId: 'window:main',
      grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
    };
    const denied = { payload: { kind: 'permission_denied' } };
    for (const caller of [
      PIPELINE_DEFINITION_AGENT_CALLER,
      PIPELINE_DEFINITION_REMOTE_CONTROL_CALLER,
      window,
      { ...window, principalId: 'local-user', interfaceKind: 'cli' as const },
    ]) {
      expect(caller.grants).not.toContain(PIPELINE_GRANTS.ownerImport);
      expect(await receiptCalls(caller)).toMatchObject([
        denied,
        denied,
        denied,
      ]);
    }
  });
});

describe('workspace items and context daemon route (CAN-9912)', () => {
  const ACME_ORG_ID = '11111111-1111-4111-8111-111111111111';
  const BETA_ORG_ID = '22222222-2222-4222-8222-222222222222';
  type ContextStore = ReturnType<typeof createDaemonWorkspaceContextStore>;

  function makeAccountEntry(
    accountId: string,
    organizations: readonly {
      id: string;
      name: string;
      role: 'OWNER' | 'ADMIN' | 'MEMBER';
    }[],
  ): CanopyCloudAccountStore.CanopyCloudAccountEntry {
    return {
      apiKey: `key-${accountId}`,
      capabilities: [],
      account: {
        id: accountId,
        email: `${accountId}@example.com`,
        name: accountId,
        role: 'DEVELOPER',
      },
      organizations: organizations.map((org) => ({
        id: org.id,
        name: org.name,
        slug: org.id,
        role: org.role,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
  }

  function createContextStream(
    store: ContextStore,
    signal?: AbortSignal,
  ): DaemonWorkspaceItemsStreamHandle {
    const queue: CanopyClientStreamFrame<CoreWorkspaceContextEvent, unknown>[] =
      [];
    const waiters: Array<() => void> = [];
    let closed = false;
    let seq = 0;

    const wake = (): void => {
      while (waiters.length > 0) {
        waiters.shift()?.();
      }
    };

    const unsubscribe = store.subscribe((event) => {
      if (closed) return;
      seq += 1;
      queue.push({
        kind: 'item',
        cursor: { daemonEpoch: 'epoch-1', sequence: seq },
        item: event,
      });
      wake();
    });

    const close = (): void => {
      if (closed) return;
      closed = true;
      unsubscribe();
      wake();
    };

    if (signal?.aborted) {
      close();
    } else {
      signal?.addEventListener('abort', close, { once: true });
    }

    const frames: AsyncIterable<
      CanopyClientStreamFrame<CoreWorkspaceContextEvent, unknown>
    > = {
      [Symbol.asyncIterator](): AsyncIterator<
        CanopyClientStreamFrame<CoreWorkspaceContextEvent, unknown>
      > {
        return {
          async next(): Promise<
            IteratorResult<
              CanopyClientStreamFrame<CoreWorkspaceContextEvent, unknown>
            >
          > {
            while (queue.length === 0 && !closed) {
              await new Promise<void>((resolve) => {
                waiters.push(resolve);
              });
            }
            const nextFrame = queue.shift();
            if (nextFrame !== undefined) {
              return { value: nextFrame, done: false };
            }
            return { value: undefined, done: true };
          },
        };
      },
    };

    return { frames, close };
  }

  function createStoreBackedClient(
    store: ContextStore,
    options: {
      readonly onGet?: (
        params: CoreWorkspaceItemGetParams,
      ) => Promise<CoreWorkspaceItem>;
      readonly onImport?: (
        params: CoreWorkspaceItemImportParams,
      ) => Promise<CoreWorkspaceItemImportResult>;
      readonly advertisedOperations?: ReadonlySet<string>;
      /** Answers a set instead of the store; `lose` drops the connection. */
      readonly onSet?: (
        params: CoreWorkspaceContextSetParams,
        lose: () => void,
      ) => Promise<CoreWorkspaceContextSnapshot> | undefined;
    } = {},
  ): {
    readonly client: DaemonWorkspaceItemsClient;
    readonly abort: () => void;
    readonly openStreamCount: () => number;
  } {
    const controller = new AbortController();
    const identity = { epoch: Math.random() };
    let streamsOpened = 0;

    function query(
      name: 'core.workspace.item.get',
      params: CoreWorkspaceItemGetParams,
    ): Promise<CoreWorkspaceItem>;
    function query(
      name: 'core.workspace.item.list',
      params: CoreWorkspaceItemListParams,
    ): Promise<CoreWorkspaceItemListResult>;
    function query(
      name: 'core.workspace.context.get',
      params: Record<string, never>,
    ): Promise<CoreWorkspaceContextSnapshot>;
    function query(
      name: string,
      params?:
        | CoreWorkspaceItemGetParams
        | CoreWorkspaceItemListParams
        | Record<string, never>,
    ): Promise<
      | CoreWorkspaceItem
      | CoreWorkspaceItemListResult
      | CoreWorkspaceContextSnapshot
    > {
      if (name === 'core.workspace.context.get') return store.get();
      if (
        name === 'core.workspace.item.get' &&
        params !== undefined &&
        'itemId' in params &&
        typeof params.itemId === 'string' &&
        options.onGet
      ) {
        return options.onGet({ itemId: params.itemId });
      }
      return Promise.reject(new Error(`Unexpected query ${name}`));
    }

    function instruction(
      name: 'core.workspace.item.import',
      params: CoreWorkspaceItemImportParams,
    ): Promise<CoreWorkspaceItemImportResult>;
    function instruction(
      name: 'core.workspace.item.upsert',
      params: CoreWorkspaceItemUpsertParams,
    ): Promise<CoreWorkspaceItem>;
    function instruction(
      name: 'core.workspace.item.delete',
      params: CoreWorkspaceItemDeleteParams,
    ): Promise<CoreWorkspaceItemDeleteResult>;
    function instruction(
      name: 'core.workspace.item.rollbackPromoted',
      params: CoreWorkspaceItemRollbackPromotedParams,
    ): Promise<CoreWorkspaceItemRollbackPromotedResult>;
    function instruction(
      name: 'core.workspace.context.set',
      params: CoreWorkspaceContextSetParams,
    ): Promise<CoreWorkspaceContextSnapshot>;
    function instruction(
      name: 'core.workspace.context.syncAccount',
      params: CoreWorkspaceContextSyncAccountParams,
    ): Promise<CoreWorkspaceContextSnapshot>;
    function instruction(
      name: string,
      input:
        | CoreWorkspaceItemImportParams
        | CoreWorkspaceItemUpsertParams
        | CoreWorkspaceItemDeleteParams
        | CoreWorkspaceItemRollbackPromotedParams
        | CoreWorkspaceContextSetParams
        | CoreWorkspaceContextSyncAccountParams,
    ): Promise<
      | CoreWorkspaceItem
      | CoreWorkspaceItemImportResult
      | CoreWorkspaceItemDeleteResult
      | CoreWorkspaceItemRollbackPromotedResult
      | CoreWorkspaceContextSnapshot
    > {
      if (name === 'core.workspace.context.set' && 'context' in input) {
        return (
          options.onSet?.(input, () => controller.abort()) ??
          store.set(input.context, input.expectedRevision)
        );
      }
      if (
        name === 'core.workspace.context.syncAccount' &&
        'accountId' in input
      ) {
        return store.syncAccount(input);
      }
      if (
        name === 'core.workspace.item.import' &&
        'sources' in input &&
        options.onImport
      ) {
        return options.onImport(input);
      }
      return Promise.reject(new Error(`Unexpected instruction ${name}`));
    }

    const client: DaemonWorkspaceItemsClient = {
      signal: controller.signal,
      identity,
      manifest: {
        has: (_kind, name) =>
          options.advertisedOperations
            ? options.advertisedOperations.has(name)
            : true,
      },
      query,
      instruction,
      openStream: (_name, _params, streamOptions) => {
        streamsOpened += 1;
        const combined = streamOptions?.signal
          ? AbortSignal.any([controller.signal, streamOptions.signal])
          : controller.signal;
        return Promise.resolve(createContextStream(store, combined));
      },
    };

    return {
      client,
      abort: () => controller.abort(),
      openStreamCount: () => streamsOpened,
    };
  }

  function createReconnectableSession(initial: DaemonWorkspaceItemsClient): {
    readonly session: DaemonWorkspaceItemsSession;
    reconnect(next: DaemonWorkspaceItemsClient): void;
  } {
    const sessionController = new AbortController();
    let current = initial;
    let leaseSeq = 1;
    const registrations = new Map<
      string,
      (
        lease: { readonly leaseId: string },
        connected: DaemonWorkspaceItemsClient,
      ) => void | Promise<void>
    >();

    const session: DaemonWorkspaceItemsSession = {
      signal: sessionController.signal,
      get client(): DaemonWorkspaceItemsClient {
        return current;
      },
      lease: {
        register(key, issue) {
          registrations.set(key, issue);
          void issue({ leaseId: `lease-${leaseSeq}` }, current);
          return () => {
            if (registrations.get(key) === issue) {
              registrations.delete(key);
            }
          };
        },
      },
    };

    return {
      session,
      reconnect(next) {
        current = next;
        leaseSeq += 1;
        for (const issue of registrations.values()) {
          void issue({ leaseId: `lease-${leaseSeq}` }, current);
        }
      },
    };
  }

  let dataRoot: string;

  beforeEach(() => {
    dataRoot = mkdtempSync(join(tmpdir(), 'canopy-can9912-route-'));
    jest
      .spyOn(DesktopPaths, 'getWorkspaceContextFilePath')
      .mockReturnValue(join(dataRoot, 'workspace-context.json'));
    jest
      .spyOn(HostedFeatures, 'organizationProjectsAvailable')
      .mockReturnValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dataRoot, { recursive: true, force: true });
  });

  it('T1w selects every platform: Windows main is the spawned daemon proven peer since CAN-5771 D19', () => {
    expect(DAEMON_WORKSPACE_ITEMS_PLATFORMS).toMatchObject({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it('T1a keeps an attached win32 desktop item import and delete in process before the send (CAN-9905)', async () => {
    // A desktop that did not spawn the daemon sends no peer proof. With W5
    // composed it still holds core.workspace.read/write, so the item ops are
    // advertised, but neither the peer-only context ops nor the item write
    // marker are: the route must not send a write the daemon would refuse
    // with permission_denied after the send.
    const store = createDaemonWorkspaceContextStore({ dataRoot });
    const onImport = jest.fn(() => Promise.resolve({ outcomes: [] }));
    const attached = createStoreBackedClient(store, {
      advertisedOperations: new Set([
        'core.workspace.item.get',
        'core.workspace.item.list',
        'core.workspace.item.import',
        'core.workspace.item.delete',
      ]),
      onImport,
    });
    const instructionSpy = jest.spyOn(attached.client, 'instruction');
    const { session } = createReconnectableSession(attached.client);
    const route = createDaemonWorkspaceItemsRoute({
      platform: () => 'win32',
      isLatched: () => false,
      noteFallback: () => undefined,
      setConsumerEnabled: () => undefined,
      getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
      getSession: () => Promise.resolve(session),
      onLeaseActive: () => (): void => undefined,
    });
    const itemId = encodeStoredWorkspaceItemId({
      workspaceId: 'proj-1',
      worktreeId: 'wt-1',
      kind: 'attachment',
      name: 'photo.png',
    });
    if (itemId === null) throw new Error('Expected encoded attachment ID.');
    const importFallback = jest.fn(() => Promise.resolve({ outcomes: [] }));
    await expect(
      route.importWorkspaceItems(
        {
          workspaceId: 'proj-1',
          worktreeId: 'wt-1',
          kind: 'attachment',
          sources: [
            {
              kind: 'inline',
              filename: 'photo.png',
              dataBase64: Buffer.from('png').toString('base64'),
            },
          ],
        },
        'attached-import',
        importFallback,
      ),
    ).resolves.toEqual({ outcomes: [] });
    expect(importFallback).toHaveBeenCalledTimes(1);

    const deleteFallback = jest.fn(() =>
      Promise.resolve({ deleted: true } as never),
    );
    await expect(
      route.deleteWorkspaceItem(
        { itemId, expectedRevision: 1 },
        'attached-delete',
        deleteFallback,
      ),
    ).resolves.toEqual({ deleted: true });
    expect(deleteFallback).toHaveBeenCalledTimes(1);
    expect(onImport).not.toHaveBeenCalled();
    expect(instructionSpy).not.toHaveBeenCalled();
  });

  it('converges desktop and daemon contexts on equal-revision A -> B -> A account roundtrip', async () => {
    const accountA = makeAccountEntry('acct-a', [
      { id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' },
    ]);
    const accountB = makeAccountEntry('acct-b', []);
    const accountEvents: {
      emit:
        | ((
            entry: CanopyCloudAccountStore.CanopyCloudAccountEntry | null,
          ) => void)
        | null;
    } = { emit: null };
    jest
      .spyOn(CanopyCloudAccountStore, 'readCanopyCloudAccountWithStatus')
      .mockResolvedValue({ status: 'ok', entry: accountA });
    jest
      .spyOn(CanopyCloudAccountStore, 'subscribeCanopyCloudAccountChanges')
      .mockImplementation((listener) => {
        accountEvents.emit = listener;
        return (): void => {
          accountEvents.emit = null;
        };
      });

    const store = createDaemonWorkspaceContextStore({ dataRoot });
    const daemonClient = createStoreBackedClient(store);
    const { session } = createReconnectableSession(daemonClient.client);
    const route = createDaemonWorkspaceItemsRoute({
      platform: () => 'darwin',
      isLatched: () => false,
      noteFallback: () => undefined,
      setConsumerEnabled: () => undefined,
      getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
      getSession: () => Promise.resolve(session),
      onLeaseActive: () => (): void => undefined,
    });

    const service = createWorkspaceContextService({
      daemonBridge: route.workspaceContextBridge,
    });
    try {
      await service.initialize();
      await service.setContext({
        kind: 'organization',
        organizationId: ACME_ORG_ID,
      });
      expect(service.getState()).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 1,
      });

      accountEvents.emit?.(accountB);
      await service.whenIdle();
      expect(service.getState()).toMatchObject({
        context: { kind: 'personal' },
        revision: 2,
      });

      // Return to A: both desktop and daemon fence to revision 3, and desktop
      // must adopt the daemon's restored Acme selection at equal revision 3.
      accountEvents.emit?.(accountA);
      await service.whenIdle();

      expect(service.getState()).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 3,
      });
      const daemonSnapshot = await route.getWorkspaceContext(() =>
        Promise.reject(new Error('unexpected local fallback')),
      );
      expect(daemonSnapshot).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 3,
      });
    } finally {
      service.dispose();
      store.dispose();
    }
  });

  it('re-syncs account state and re-opens context events on daemon reconnect and after initial sync fallback', async () => {
    const accountA = makeAccountEntry('acct-a', [
      { id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' },
    ]);
    jest
      .spyOn(CanopyCloudAccountStore, 'readCanopyCloudAccountWithStatus')
      .mockResolvedValue({ status: 'ok', entry: accountA });
    jest
      .spyOn(CanopyCloudAccountStore, 'subscribeCanopyCloudAccountChanges')
      .mockReturnValue(() => undefined);

    // Part 1: crash/respawn reconnect on an existing leased session.
    const store1 = createDaemonWorkspaceContextStore({ dataRoot });
    const client1 = createStoreBackedClient(store1);
    const managed = createReconnectableSession(client1.client);
    const route = createDaemonWorkspaceItemsRoute({
      platform: () => 'darwin',
      isLatched: () => false,
      noteFallback: () => undefined,
      setConsumerEnabled: () => undefined,
      getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
      getSession: () => Promise.resolve(managed.session),
      onLeaseActive: () => (): void => undefined,
    });

    const service = createWorkspaceContextService({
      daemonBridge: route.workspaceContextBridge,
    });
    const broadcasts: WorkspaceContextBroadcast[] = [];
    service.subscribe((event) => broadcasts.push(event));

    const store2 = createDaemonWorkspaceContextStore({ dataRoot });
    const client2 = createStoreBackedClient(store2);
    try {
      await service.initialize();
      await service.setContext({
        kind: 'organization',
        organizationId: ACME_ORG_ID,
      });
      expect(service.getState()).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 1,
      });

      // Simulate daemon crash + respawn into fresh store2 (initially accountId=null, rev 0).
      client1.abort();
      store1.dispose();
      managed.reconnect(client2.client);

      // Context read awaits account re-sync and returns the restored org + memberships.
      const afterRestart = await route.getWorkspaceContext(() =>
        Promise.reject(new Error('unexpected local fallback')),
      );
      expect(afterRestart).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 1,
        organizations: [{ id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' }],
      });

      // Switch using the previously issued revision (1) succeeds on the fresh daemon.
      const switched = await service.setContext({ kind: 'personal' }, 1);
      expect(switched).toMatchObject({
        context: { kind: 'personal' },
        revision: 2,
      });

      // External switch on the replacement daemon reaches desktop via re-opened stream.
      expect(client2.openStreamCount()).toBeGreaterThanOrEqual(1);
      await store2.set(
        { kind: 'organization', organizationId: ACME_ORG_ID },
        2,
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(service.getState()).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 3,
      });
      expect(
        broadcasts.some(
          (event) =>
            event.revision === 3 &&
            event.context.kind === 'organization' &&
            event.context.organizationId === ACME_ORG_ID,
        ),
      ).toBe(true);
    } finally {
      service.dispose();
      store2.dispose();
    }

    // Part 2: recovery when initial syncAccount fell back while daemon was unavailable.
    const store3 = createDaemonWorkspaceContextStore({ dataRoot });
    const client3 = createStoreBackedClient(store3);
    const { session: session3 } = createReconnectableSession(client3.client);
    let daemonAvailable = false;
    const recoveryRoute = createDaemonWorkspaceItemsRoute({
      platform: () => 'darwin',
      isLatched: () => false,
      noteFallback: () => undefined,
      setConsumerEnabled: () => undefined,
      getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
      getSession: () => {
        if (daemonAvailable) return Promise.resolve(session3);
        const unreachable = new Error('daemon starting');
        markUnreachable(unreachable, 'start_failed');
        return Promise.reject(unreachable);
      },
      onLeaseActive: () => (): void => undefined,
    });
    const recoveryService = createWorkspaceContextService({
      daemonBridge: recoveryRoute.workspaceContextBridge,
    });
    try {
      await recoveryService.initialize();
      daemonAvailable = true;

      // Without any new account event, the first daemon context read syncs
      // account A and returns its persisted selection + memberships.
      const synced = await recoveryRoute.getWorkspaceContext(() =>
        Promise.reject(new Error('unexpected local fallback')),
      );
      expect(synced).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 3,
        organizations: [{ id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' }],
      });
    } finally {
      recoveryService.dispose();
      store3.dispose();
    }
  });

  it('does not fall back locally or duplicate attachments when an import response is lost after commit', async () => {
    const attachmentsDir = join(
      dataRoot,
      'workspaces',
      'proj-1',
      'attachments',
      'wt-1',
    );
    mkdirSync(attachmentsDir, { recursive: true });

    const store = createDaemonWorkspaceContextStore({ dataRoot });
    let abortClient = (): void => undefined;
    const daemonClient = createStoreBackedClient(store, {
      onImport: () => {
        // Simulate daemon committing photo.png before connection drops.
        writeFileSync(join(attachmentsDir, 'photo.png'), Buffer.from('png'));
        abortClient();
        return Promise.reject(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'Connection closed before response arrived.',
            retry: { kind: 'same_idempotency_key' },
          }),
        );
      },
    });
    abortClient = daemonClient.abort;
    const { session } = createReconnectableSession(daemonClient.client);
    const route = createDaemonWorkspaceItemsRoute({
      platform: () => 'darwin',
      isLatched: () => false,
      noteFallback: () => undefined,
      setConsumerEnabled: () => undefined,
      getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
      getSession: () => Promise.resolve(session),
      onLeaseActive: () => (): void => undefined,
    });

    const inProcess = jest.fn(() => {
      writeFileSync(join(attachmentsDir, 'photo-2.png'), Buffer.from('png'));
      return Promise.resolve({ outcomes: [] });
    });

    try {
      await expect(
        route.importWorkspaceItems(
          {
            workspaceId: 'proj-1',
            worktreeId: 'wt-1',
            kind: 'attachment',
            sources: [
              {
                kind: 'inline',
                filename: 'photo.png',
                dataBase64: Buffer.from('png').toString('base64'),
              },
            ],
          },
          'import-key-1',
          inProcess,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
          details: { idempotencyKey: 'import-key-1' },
        },
      });
      expect(inProcess).not.toHaveBeenCalled();
      expect(readdirSync(attachmentsDir)).toEqual(['photo.png']);

      // Pre-dispatch refusal (operation not advertised) still falls back safely.
      const olderClient = createStoreBackedClient(store, {
        advertisedOperations: new Set<string>(),
      });
      const { session: olderSession } = createReconnectableSession(
        olderClient.client,
      );
      const olderRoute = createDaemonWorkspaceItemsRoute({
        platform: () => 'darwin',
        isLatched: () => false,
        noteFallback: () => undefined,
        setConsumerEnabled: () => undefined,
        getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
        getSession: () => Promise.resolve(olderSession),
        onLeaseActive: () => (): void => undefined,
      });
      const fallbackResult: CoreWorkspaceItemImportResult = { outcomes: [] };
      const preDispatchInProcess = jest.fn(() =>
        Promise.resolve(fallbackResult),
      );
      await expect(
        olderRoute.importWorkspaceItems(
          {
            workspaceId: 'proj-1',
            worktreeId: 'wt-1',
            kind: 'attachment',
            sources: [
              {
                kind: 'inline',
                filename: 'photo.png',
                dataBase64: Buffer.from('png').toString('base64'),
              },
            ],
          },
          'import-key-2',
          preDispatchInProcess,
        ),
      ).resolves.toBe(fallbackResult);
      expect(preDispatchInProcess).toHaveBeenCalledTimes(1);
    } finally {
      store.dispose();
    }
  });

  it('publishes desktop accountEpoch consistently across IPC get, set, and broadcasts so hydrated windows accept valid switches', async () => {
    const accountA = makeAccountEntry('acct-a', [
      { id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' },
    ]);
    const accountB = makeAccountEntry('acct-b', []);
    const accountEvents: {
      emit:
        | ((
            entry: CanopyCloudAccountStore.CanopyCloudAccountEntry | null,
          ) => void)
        | null;
    } = { emit: null };
    jest
      .spyOn(CanopyCloudAccountStore, 'readCanopyCloudAccountWithStatus')
      .mockResolvedValue({ status: 'ok', entry: accountA });
    jest
      .spyOn(CanopyCloudAccountStore, 'subscribeCanopyCloudAccountChanges')
      .mockImplementation((listener) => {
        accountEvents.emit = listener;
        return (): void => {
          accountEvents.emit = null;
        };
      });

    const store1 = createDaemonWorkspaceContextStore({ dataRoot });
    const client1 = createStoreBackedClient(store1);
    const managed = createReconnectableSession(client1.client);
    const route = createDaemonWorkspaceItemsRoute({
      platform: () => 'darwin',
      isLatched: () => false,
      noteFallback: () => undefined,
      setConsumerEnabled: () => undefined,
      getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
      getSession: () => Promise.resolve(managed.session),
      onLeaseActive: () => (): void => undefined,
    });
    const service = createWorkspaceContextService({
      daemonBridge: route.workspaceContextBridge,
    });

    // Mirror the renderer's workspaceContextStore.applyBroadcast epoch check:
    // any broadcast with accountEpoch < mainAccountEpoch is discarded.
    interface HydratedWindowMirror {
      mainAccountEpoch: number | null;
      context:
        | { kind: 'personal' }
        | { kind: 'organization'; organizationId: string };
      revision: number;
      applyBroadcast(broadcast: WorkspaceContextBroadcast): void;
    }
    const hydratedWindow: HydratedWindowMirror = {
      mainAccountEpoch: null,
      context: { kind: 'personal' },
      revision: 0,
      applyBroadcast(broadcast: WorkspaceContextBroadcast): void {
        if (
          broadcast.accountEpoch !== undefined &&
          this.mainAccountEpoch !== null &&
          broadcast.accountEpoch < this.mainAccountEpoch
        ) {
          return;
        }
        this.context = broadcast.context;
        this.revision = broadcast.revision;
        if (broadcast.accountEpoch !== undefined) {
          this.mainAccountEpoch = broadcast.accountEpoch;
        }
      },
    };
    service.subscribe((broadcast) => hydratedWindow.applyBroadcast(broadcast));

    const store2 = createDaemonWorkspaceContextStore({ dataRoot });
    const client2 = createStoreBackedClient(store2);
    try {
      await service.initialize();
      // Daemon's internal syncAccount bumped its own epoch to 1, while desktop
      // authority generation stays 0 until a real account change.
      expect((await store1.get()).accountEpoch).toBe(1);
      expect(service.accountEpoch()).toBe(0);

      const hydrated = await readWorkspaceContextSnapshotForIpc(
        service,
        (inProcess) => route.getWorkspaceContext(inProcess),
      );
      expect(hydrated.accountEpoch).toBe(0);
      hydratedWindow.mainAccountEpoch = hydrated.accountEpoch ?? null;
      hydratedWindow.context = hydrated.context;
      hydratedWindow.revision = hydrated.revision;

      // Switch context: broadcast carries desktop epoch 0, so the hydrated
      // window accepts it instead of dropping it against daemon epoch 1.
      await service.setContext({
        kind: 'organization',
        organizationId: ACME_ORG_ID,
      });
      expect(hydratedWindow).toMatchObject({
        mainAccountEpoch: 0,
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 1,
      });

      // Reconnect to a replacement daemon store (bumping daemon epoch again)
      // and re-hydrate: IPC get still exposes desktop epoch 0, and subsequent
      // broadcasts continue to apply.
      client1.abort();
      store1.dispose();
      managed.reconnect(client2.client);

      const rehydrated = await readWorkspaceContextSnapshotForIpc(
        service,
        (inProcess) => route.getWorkspaceContext(inProcess),
      );
      expect(rehydrated.accountEpoch).toBe(0);
      hydratedWindow.mainAccountEpoch = rehydrated.accountEpoch ?? null;

      await service.setContext({ kind: 'personal' }, 1);
      expect(hydratedWindow).toMatchObject({
        mainAccountEpoch: 0,
        context: { kind: 'personal' },
        revision: 2,
      });

      // Real account change advances desktop epoch to 1 across broadcasts and IPC get.
      accountEvents.emit?.(accountB);
      await service.whenIdle();
      expect(service.accountEpoch()).toBe(1);
      expect(hydratedWindow.mainAccountEpoch).toBe(1);
      const afterAccountChange = await readWorkspaceContextSnapshotForIpc(
        service,
        (inProcess) => route.getWorkspaceContext(inProcess),
      );
      expect(afterAccountChange.accountEpoch).toBe(1);
    } finally {
      service.dispose();
      store1.dispose();
      store2.dispose();
    }
  });

  it('reconciles acknowledged fallback writes against a surviving daemon without rewinding the revision fence', async () => {
    const accountA = makeAccountEntry('acct-a', [
      { id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' },
    ]);
    const accountB = makeAccountEntry('acct-b', []);
    const accountEvents: {
      emit:
        | ((
            entry: CanopyCloudAccountStore.CanopyCloudAccountEntry | null,
          ) => void)
        | null;
    } = { emit: null };
    jest
      .spyOn(CanopyCloudAccountStore, 'readCanopyCloudAccountWithStatus')
      .mockResolvedValue({ status: 'ok', entry: accountA });
    jest
      .spyOn(CanopyCloudAccountStore, 'subscribeCanopyCloudAccountChanges')
      .mockImplementation((listener) => {
        accountEvents.emit = listener;
        return (): void => {
          accountEvents.emit = null;
        };
      });

    // One surviving daemon store stays alive in memory across the temporary disconnect.
    const survivingStore = createDaemonWorkspaceContextStore({ dataRoot });
    const client1 = createStoreBackedClient(survivingStore);
    const managed = createReconnectableSession(client1.client);
    let daemonAvailable = true;
    const route = createDaemonWorkspaceItemsRoute({
      platform: () => 'darwin',
      isLatched: () => false,
      noteFallback: () => undefined,
      setConsumerEnabled: () => undefined,
      getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
      getSession: () => {
        if (daemonAvailable) return Promise.resolve(managed.session);
        const unreachable = new Error('daemon temporarily unreachable');
        markUnreachable(unreachable, 'start_failed');
        return Promise.reject(unreachable);
      },
      onLeaseActive: () => (): void => undefined,
    });
    const service = createWorkspaceContextService({
      daemonBridge: route.workspaceContextBridge,
    });

    try {
      await service.initialize();
      await service.setContext({
        kind: 'organization',
        organizationId: ACME_ORG_ID,
      });
      expect(service.getState()).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 1,
      });

      // Temporarily lose daemon reachability and switch locally to Personal/rev 2.
      daemonAvailable = false;
      const localFallback = await service.setContext({ kind: 'personal' }, 1);
      expect(localFallback).toMatchObject({
        context: { kind: 'personal' },
        revision: 2,
      });
      // Surviving daemon still has pre-fallback Acme/rev 1 in memory before reconnect.
      expect(await survivingStore.get()).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 1,
      });

      // Reconnect a replacement client to the SAME surviving daemon store.
      const client2 = createStoreBackedClient(survivingStore);
      client1.abort();
      daemonAvailable = true;
      managed.reconnect(client2.client);

      const afterReconnect = await readWorkspaceContextSnapshotForIpc(
        service,
        (inProcess) => route.getWorkspaceContext(inProcess),
      );
      expect(afterReconnect).toMatchObject({
        context: { kind: 'personal' },
        revision: 2,
      });
      expect(service.getState()).toMatchObject({
        context: { kind: 'personal' },
        revision: 2,
      });
      expect(await survivingStore.get()).toMatchObject({
        context: { kind: 'personal' },
        revision: 2,
      });

      // Delayed stale revision 1 must be rejected, while current revision 2 succeeds.
      await expect(
        service.setContext(
          { kind: 'organization', organizationId: ACME_ORG_ID },
          1,
        ),
      ).rejects.toThrow(WorkspaceContextError);
      await expect(
        service.setContext(
          { kind: 'organization', organizationId: ACME_ORG_ID },
          2,
        ),
      ).resolves.toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 3,
      });

      // Second fallback write followed by cross-account A -> B -> A on the
      // surviving daemon reloads disk persistence instead of restoring stale Acme.
      daemonAvailable = false;
      await service.setContext({ kind: 'personal' }, 3);
      expect(service.getState()).toMatchObject({
        context: { kind: 'personal' },
        revision: 4,
      });

      daemonAvailable = true;
      accountEvents.emit?.(accountB);
      await service.whenIdle();
      expect(service.getState()).toMatchObject({
        context: { kind: 'personal' },
        revision: 5,
      });

      accountEvents.emit?.(accountA);
      await service.whenIdle();
      expect(service.getState()).toMatchObject({
        context: { kind: 'personal' },
        revision: 6,
      });
      expect(await survivingStore.get()).toMatchObject({
        context: { kind: 'personal' },
        revision: 6,
      });
    } finally {
      service.dispose();
      survivingStore.dispose();
    }
  });

  it.each([
    ['the renderer, which sends its revision', 1, 2],
    ['a deep link, which sends none', undefined, undefined],
  ] as const)(
    'refuses a set from %s that was sent before the connection was lost when the resumed daemon reads it after a later switch (CAN-10139)',
    async (_caller, lostRevision, laterRevision) => {
      const accountA = makeAccountEntry('acct-a', [
        { id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' },
      ]);
      jest
        .spyOn(CanopyCloudAccountStore, 'readCanopyCloudAccountWithStatus')
        .mockResolvedValue({ status: 'ok', entry: accountA });
      jest
        .spyOn(CanopyCloudAccountStore, 'subscribeCanopyCloudAccountChanges')
        .mockImplementation(() => (): void => undefined);

      // A window's switch (workspace-context:set, IPC_CHANNELS.workspaceContextSet)
      // reaches core.workspace.context.set through this service and route.
      const survivingStore = createDaemonWorkspaceContextStore({ dataRoot });
      // The daemon stalls after reading one set: the connection drops before
      // its reply, and the set stays in the daemon's buffer.
      const buffered: CoreWorkspaceContextSetParams[] = [];
      let loseNextSet = false;
      const client1 = createStoreBackedClient(survivingStore, {
        onSet: (params, lose) => {
          if (!loseNextSet) return undefined;
          loseNextSet = false;
          buffered.push(params);
          lose();
          return Promise.reject(new Error('connection dropped'));
        },
      });
      const managed = createReconnectableSession(client1.client);
      const route = createDaemonWorkspaceItemsRoute({
        platform: () => 'darwin',
        isLatched: () => false,
        noteFallback: () => undefined,
        setConsumerEnabled: () => undefined,
        getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
        getSession: () => Promise.resolve(managed.session),
        onLeaseActive: () => (): void => undefined,
      });
      const service = createWorkspaceContextService({
        daemonBridge: route.workspaceContextBridge,
      });

      try {
        await service.initialize();
        await service.setContext({
          kind: 'organization',
          organizationId: ACME_ORG_ID,
        });
        expect(await survivingStore.get()).toMatchObject({ revision: 1 });

        // Sent, then lost: main falls back and switches to Personal itself.
        loseNextSet = true;
        await expect(
          service.setContext({ kind: 'personal' }, lostRevision),
        ).resolves.toMatchObject({
          context: { kind: 'personal' },
          revision: 2,
        });
        expect(buffered).toHaveLength(1);

        // Reconnected, the person switches back to Acme.
        managed.reconnect(createStoreBackedClient(survivingStore).client);
        await expect(
          service.setContext(
            { kind: 'organization', organizationId: ACME_ORG_ID },
            laterRevision,
          ),
        ).resolves.toMatchObject({
          context: { kind: 'organization', organizationId: ACME_ORG_ID },
          revision: 3,
        });

        // The resumed daemon now reads the buffered set: it is stale.
        const [late] = buffered;
        if (late === undefined) throw new Error('Expected a buffered set.');
        await expect(
          survivingStore.set(late.context, late.expectedRevision),
        ).rejects.toThrow('Workspace context changed elsewhere');
        expect(await survivingStore.get()).toMatchObject({
          context: { kind: 'organization', organizationId: ACME_ORG_ID },
          revision: 3,
        });
      } finally {
        service.dispose();
        survivingStore.dispose();
      }
    },
  );

  it('preserves the cross-account revision fence across a signed-out daemon restart', async () => {
    const accountA = makeAccountEntry('acct-a', [
      { id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' },
    ]);
    const accountB = makeAccountEntry('acct-b', [
      { id: BETA_ORG_ID, name: 'Beta', role: 'OWNER' },
    ]);
    const accountEvents: {
      emit:
        | ((
            entry: CanopyCloudAccountStore.CanopyCloudAccountEntry | null,
          ) => void)
        | null;
    } = { emit: null };
    jest
      .spyOn(CanopyCloudAccountStore, 'readCanopyCloudAccountWithStatus')
      .mockResolvedValue({ status: 'ok', entry: accountA });
    jest
      .spyOn(CanopyCloudAccountStore, 'subscribeCanopyCloudAccountChanges')
      .mockImplementation((listener) => {
        accountEvents.emit = listener;
        return (): void => {
          accountEvents.emit = null;
        };
      });

    const store1 = createDaemonWorkspaceContextStore({ dataRoot });
    const client1 = createStoreBackedClient(store1);
    const managed = createReconnectableSession(client1.client);
    const route = createDaemonWorkspaceItemsRoute({
      platform: () => 'darwin',
      isLatched: () => false,
      noteFallback: () => undefined,
      setConsumerEnabled: () => undefined,
      getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
      getSession: () => Promise.resolve(managed.session),
      onLeaseActive: () => (): void => undefined,
    });
    const service = createWorkspaceContextService({
      daemonBridge: route.workspaceContextBridge,
    });

    const store2 = createDaemonWorkspaceContextStore({ dataRoot });
    const client2 = createStoreBackedClient(store2);
    try {
      await service.initialize();
      await service.setContext({
        kind: 'organization',
        organizationId: ACME_ORG_ID,
      });
      await service.setContext({ kind: 'personal' }, 1);
      expect(service.getState()).toMatchObject({
        context: { kind: 'personal' },
        revision: 2,
      });

      // Sign out cleanly, then replace the daemon while desktop stays signed out.
      accountEvents.emit?.(null);
      await service.whenIdle();
      expect(service.getState()).toMatchObject({
        context: { kind: 'personal' },
        revision: 0,
        organizations: [],
      });

      client1.abort();
      store1.dispose();
      managed.reconnect(client2.client);

      // Sign in as previously unseen account B on the fresh replacement daemon.
      accountEvents.emit?.(accountB);
      await service.whenIdle();

      expect(service.getState()).toMatchObject({
        context: { kind: 'personal' },
        revision: 3,
        organizations: [{ id: BETA_ORG_ID, name: 'Beta', role: 'OWNER' }],
      });
      expect(await store2.get()).toMatchObject({
        context: { kind: 'personal' },
        revision: 3,
      });

      // Stale requests minted under account A (revision 0 or 2) must be rejected on B.
      await expect(
        service.setContext(
          { kind: 'organization', organizationId: BETA_ORG_ID },
          0,
        ),
      ).rejects.toMatchObject({ code: 'stale-revision' });
      await expect(
        service.setContext(
          { kind: 'organization', organizationId: BETA_ORG_ID },
          2,
        ),
      ).rejects.toMatchObject({ code: 'stale-revision' });

      // A request at B's fenced revision (3) succeeds.
      await expect(
        service.setContext(
          { kind: 'organization', organizationId: BETA_ORG_ID },
          3,
        ),
      ).resolves.toMatchObject({
        context: { kind: 'organization', organizationId: BETA_ORG_ID },
        revision: 4,
      });
    } finally {
      service.dispose();
      store1.dispose();
      store2.dispose();
    }

    // Even when account A stayed at revision 0 before sign-out and the fresh
    // daemon connects lazily on account B sign-in, B must fence past revision 0.
    const zeroRevDir = mkdtempSync(join(tmpdir(), 'canopy-can9912-fence0-'));
    jest
      .spyOn(DesktopPaths, 'getWorkspaceContextFilePath')
      .mockReturnValue(join(zeroRevDir, 'workspace-context.json'));
    const store3 = createDaemonWorkspaceContextStore({ dataRoot: zeroRevDir });
    const client3 = createStoreBackedClient(store3);
    const store4 = createDaemonWorkspaceContextStore({ dataRoot: zeroRevDir });
    const client4 = createStoreBackedClient(store4);
    let activeClient = client3.client;
    const lazySession: DaemonWorkspaceItemsSession = {
      signal: new AbortController().signal,
      get client(): DaemonWorkspaceItemsClient {
        return activeClient;
      },
      lease: {
        register() {
          return () => undefined;
        },
      },
    };
    const lazyRoute = createDaemonWorkspaceItemsRoute({
      platform: () => 'darwin',
      isLatched: () => false,
      noteFallback: () => undefined,
      setConsumerEnabled: () => undefined,
      getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
      getSession: () => Promise.resolve(lazySession),
      onLeaseActive: () => (): void => undefined,
    });
    const lazyService = createWorkspaceContextService({
      daemonBridge: lazyRoute.workspaceContextBridge,
    });
    try {
      await lazyService.initialize();
      expect(lazyService.getState().revision).toBe(0);

      accountEvents.emit?.(null);
      await lazyService.whenIdle();

      client3.abort();
      store3.dispose();
      activeClient = client4.client;

      accountEvents.emit?.(accountB);
      await lazyService.whenIdle();

      expect(lazyService.getState().revision).toBe(1);
      await expect(
        lazyService.setContext(
          { kind: 'organization', organizationId: BETA_ORG_ID },
          0,
        ),
      ).rejects.toMatchObject({ code: 'stale-revision' });
    } finally {
      lazyService.dispose();
      store3.dispose();
      store4.dispose();
      rmSync(zeroRevDir, { recursive: true, force: true });
    }
  });

  it('re-syncs membership-only fallback updates on an existing client so joined orgs succeed and removed orgs are rejected', async () => {
    const initialAccount = makeAccountEntry('acct-a', [
      { id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' },
    ]);
    const updatedAccount = makeAccountEntry('acct-a', [
      { id: BETA_ORG_ID, name: 'Beta', role: 'OWNER' },
    ]);
    const accountEvents: {
      emit:
        | ((
            entry: CanopyCloudAccountStore.CanopyCloudAccountEntry | null,
          ) => void)
        | null;
    } = { emit: null };
    jest
      .spyOn(CanopyCloudAccountStore, 'readCanopyCloudAccountWithStatus')
      .mockResolvedValue({ status: 'ok', entry: initialAccount });
    jest
      .spyOn(CanopyCloudAccountStore, 'subscribeCanopyCloudAccountChanges')
      .mockImplementation((listener) => {
        accountEvents.emit = listener;
        return (): void => {
          accountEvents.emit = null;
        };
      });

    const store = createDaemonWorkspaceContextStore({ dataRoot });
    const existingClient = createStoreBackedClient(store);
    const { session } = createReconnectableSession(existingClient.client);
    let latched = false;
    const route = createDaemonWorkspaceItemsRoute({
      platform: () => 'darwin',
      isLatched: () => latched,
      noteFallback: () => undefined,
      setConsumerEnabled: () => undefined,
      getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
      getSession: () => Promise.resolve(session),
      onLeaseActive: () => (): void => undefined,
    });
    const service = createWorkspaceContextService({
      daemonBridge: route.workspaceContextBridge,
    });

    try {
      await service.initialize();
      expect(service.getState()).toMatchObject({
        context: { kind: 'personal' },
        revision: 0,
        organizations: [{ id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' }],
      });

      // Latch daemon routing off while Personal remains selected, then apply a
      // membership-only update that joins Beta (X) and removes Acme (Y).
      latched = true;
      accountEvents.emit?.(updatedAccount);
      await service.whenIdle();

      expect(service.getState()).toMatchObject({
        context: { kind: 'personal' },
        revision: 0,
        organizations: [{ id: BETA_ORG_ID, name: 'Beta', role: 'OWNER' }],
      });

      // Resume routing on the SAME live client: removed org Acme must be
      // rejected, and newly joined org Beta must be accepted.
      latched = false;
      await expect(
        service.setContext({
          kind: 'organization',
          organizationId: ACME_ORG_ID,
        }),
      ).rejects.toMatchObject({ code: 'unknown-organization' });

      expect(service.getState().organizations).toEqual([
        { id: BETA_ORG_ID, name: 'Beta', role: 'OWNER' },
      ]);

      await expect(
        service.setContext({
          kind: 'organization',
          organizationId: BETA_ORG_ID,
        }),
      ).resolves.toMatchObject({
        context: { kind: 'organization', organizationId: BETA_ORG_ID },
        revision: 1,
        organizations: [{ id: BETA_ORG_ID, name: 'Beta', role: 'OWNER' }],
      });

      const afterSwitch = await readWorkspaceContextSnapshotForIpc(
        service,
        (inProcess) => route.getWorkspaceContext(inProcess),
      );
      expect(afterSwitch).toMatchObject({
        context: { kind: 'organization', organizationId: BETA_ORG_ID },
        revision: 1,
        organizations: [{ id: BETA_ORG_ID, name: 'Beta', role: 'OWNER' }],
      });
    } finally {
      service.dispose();
      store.dispose();
    }
  });

  it('does not mask unexpected non-Canopy exceptions from attachment import as unavailable', async () => {
    const store = createDaemonWorkspaceContextStore({ dataRoot });
    const bug = new TypeError('unexpected local import bug');
    const daemonClient = createStoreBackedClient(store, {
      onImport: () => Promise.reject(bug),
    });
    const { session } = createReconnectableSession(daemonClient.client);
    const route = createDaemonWorkspaceItemsRoute({
      platform: () => 'darwin',
      isLatched: () => false,
      noteFallback: () => undefined,
      setConsumerEnabled: () => undefined,
      getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
      getSession: () => Promise.resolve(session),
      onLeaseActive: () => (): void => undefined,
    });
    const inProcess = jest.fn(() => Promise.resolve({ outcomes: [] }));

    try {
      await expect(
        route.importWorkspaceItems(
          {
            workspaceId: 'proj-1',
            worktreeId: 'wt-1',
            kind: 'attachment',
            sources: [
              {
                kind: 'inline',
                filename: 'photo.png',
                dataBase64: Buffer.from('png').toString('base64'),
              },
            ],
          },
          'import-key-unexpected',
          inProcess,
        ),
      ).rejects.toBe(bug);
      expect(inProcess).not.toHaveBeenCalled();
    } finally {
      store.dispose();
    }
  });

  it('fails closed on unverified not_found and capability_unavailable errors in isFallbackRefusal', async () => {
    const store = createDaemonWorkspaceContextStore({ dataRoot });
    const attachmentsDir = join(
      dataRoot,
      'workspaces',
      'proj-1',
      'attachments',
      'wt-1',
    );
    mkdirSync(attachmentsDir, { recursive: true });
    const validAttachmentItemId = encodeStoredWorkspaceItemId({
      workspaceId: 'proj-1',
      worktreeId: 'wt-1',
      kind: 'attachment',
      name: 'photo.png',
    });
    if (validAttachmentItemId === null) {
      throw new Error('Expected encoded workspace attachment ID.');
    }
    const importParams: CoreWorkspaceItemImportParams = {
      workspaceId: 'proj-1',
      worktreeId: 'wt-1',
      kind: 'attachment',
      sources: [
        {
          kind: 'inline',
          filename: 'photo.png',
          dataBase64: Buffer.from('png').toString('base64'),
        },
      ],
    };

    try {
      // 1. Code-less domain not_found must fail closed (not treated as lapsed lease).
      const unverifiedNotFoundClient = createStoreBackedClient(store, {
        onGet: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'not_found',
              message: 'Attachment not found.',
              retry: { kind: 'never' },
            }),
          ),
        onImport: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'not_found',
              message: 'Attachment folder not found.',
              retry: { kind: 'never' },
            }),
          ),
      });
      const { session: s1 } = createReconnectableSession(
        unverifiedNotFoundClient.client,
      );
      const r1 = createDaemonWorkspaceItemsRoute({
        platform: () => 'darwin',
        isLatched: () => false,
        noteFallback: () => undefined,
        setConsumerEnabled: () => undefined,
        getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
        getSession: () => Promise.resolve(s1),
        onLeaseActive: () => (): void => undefined,
      });
      const fallbackGet = jest.fn(() =>
        Promise.reject(new Error('unexpected fallback')),
      );
      const fallbackImport = jest.fn(() => Promise.resolve({ outcomes: [] }));

      await expect(
        r1.getWorkspaceItem({ itemId: validAttachmentItemId }, fallbackGet),
      ).rejects.toMatchObject({
        payload: { kind: 'not_found', message: 'Attachment not found.' },
      });
      expect(fallbackGet).not.toHaveBeenCalled();

      await expect(
        r1.importWorkspaceItems(importParams, 'import-key-nf', fallbackImport),
      ).rejects.toMatchObject({
        payload: { kind: 'not_found', message: 'Attachment folder not found.' },
      });
      expect(fallbackImport).not.toHaveBeenCalled();

      // 2. Post-admission lease eviction during import must NOT fall back and duplicate files.
      const evictedLeaseClient = createStoreBackedClient(store, {
        onImport: () => {
          writeFileSync(join(attachmentsDir, 'photo.png'), Buffer.from('png'));
          return Promise.reject(
            new CanopyClientError({
              kind: 'not_found',
              message: 'The client lease expired.',
              retry: { kind: 'never' },
            }),
          );
        },
      });
      const { session: s2 } = createReconnectableSession(
        evictedLeaseClient.client,
      );
      const r2 = createDaemonWorkspaceItemsRoute({
        platform: () => 'darwin',
        isLatched: () => false,
        noteFallback: () => undefined,
        setConsumerEnabled: () => undefined,
        getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
        getSession: () => Promise.resolve(s2),
        onLeaseActive: () => (): void => undefined,
      });
      const dupFallback = jest.fn(() => {
        writeFileSync(join(attachmentsDir, 'photo-2.png'), Buffer.from('png'));
        return Promise.resolve({ outcomes: [] });
      });

      await expect(
        r2.importWorkspaceItems(
          importParams,
          'import-key-evicted',
          dupFallback,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
          details: { idempotencyKey: 'import-key-evicted' },
        },
      });
      expect(dupFallback).not.toHaveBeenCalled();
      expect(readdirSync(attachmentsDir)).toEqual(['photo.png']);

      // 3. Code-less capability_unavailable when manifest advertises the op fails closed.
      const advertisedCapClient = createStoreBackedClient(store, {
        advertisedOperations: new Set([
          'core.workspace.item.get',
          'core.workspace.item.import',
          // The proven peer's marker (see lacksPeerItemWrite).
          'core.workspace.context.get',
        ]),
        onGet: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message: 'Backend storage disabled.',
              retry: { kind: 'never' },
            }),
          ),
        onImport: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message:
                'core.workspace.item.import is not available on this connection.',
              retry: { kind: 'never' },
            }),
          ),
      });
      const { session: s3 } = createReconnectableSession(
        advertisedCapClient.client,
      );
      const r3 = createDaemonWorkspaceItemsRoute({
        platform: () => 'darwin',
        isLatched: () => false,
        noteFallback: () => undefined,
        setConsumerEnabled: () => undefined,
        getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
        getSession: () => Promise.resolve(s3),
        onLeaseActive: () => (): void => undefined,
      });
      const capFallbackGet = jest.fn(() =>
        Promise.reject(new Error('unexpected fallback')),
      );
      const capFallbackImport = jest.fn(() =>
        Promise.resolve({ outcomes: [] }),
      );

      await expect(
        r3.getWorkspaceItem({ itemId: validAttachmentItemId }, capFallbackGet),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          message: 'Backend storage disabled.',
        },
      });
      expect(capFallbackGet).not.toHaveBeenCalled();

      await expect(
        r3.importWorkspaceItems(
          importParams,
          'import-key-cap',
          capFallbackImport,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          message:
            'core.workspace.item.import is not available on this connection.',
        },
      });
      expect(capFallbackImport).not.toHaveBeenCalled();

      // 4. Genuine pre-dispatch LEASE_REQUIRED and unadvertised capability_unavailable still fall back.
      const preDispatchClient = createStoreBackedClient(store, {
        advertisedOperations: new Set<string>(),
        onGet: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message:
                'core.workspace.item.get is not available on this connection.',
              retry: { kind: 'never' },
            }),
          ),
        onImport: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'not_found',
              message:
                'This operation requires a live client lease on this connection.',
              retry: { kind: 'never' },
            }),
          ),
      });
      const { session: s4 } = createReconnectableSession(
        preDispatchClient.client,
      );
      const r4 = createDaemonWorkspaceItemsRoute({
        platform: () => 'darwin',
        isLatched: () => false,
        noteFallback: () => undefined,
        setConsumerEnabled: () => undefined,
        getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
        getSession: () => Promise.resolve(s4),
        onLeaseActive: () => (): void => undefined,
      });
      const fallbackItem: CoreWorkspaceItem = {
        itemId: validAttachmentItemId,
        workspaceId: 'proj-1',
        worktreeId: 'wt-1',
        kind: 'attachment',
        title: 'photo.png',
        content: null,
        artifactId: null,
        mediaType: null,
        sizeBytes: 3,
        origin: {},
        revision: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      const okFallbackGet = jest.fn(() => Promise.resolve(fallbackItem));
      await expect(
        r4.getWorkspaceItem({ itemId: validAttachmentItemId }, okFallbackGet),
      ).resolves.toBe(fallbackItem);
      expect(okFallbackGet).toHaveBeenCalledTimes(1);

      const leaseRequiredClient = createStoreBackedClient(store, {
        onImport: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'not_found',
              message:
                'This operation requires a live client lease on this connection.',
              retry: { kind: 'never' },
            }),
          ),
      });
      const { session: s5 } = createReconnectableSession(
        leaseRequiredClient.client,
      );
      const r5 = createDaemonWorkspaceItemsRoute({
        platform: () => 'darwin',
        isLatched: () => false,
        noteFallback: () => undefined,
        setConsumerEnabled: () => undefined,
        getFilesContext: () => Promise.resolve({ authorityId: 'local' }),
        getSession: () => Promise.resolve(s5),
        onLeaseActive: () => (): void => undefined,
      });
      const okFallbackImport = jest.fn(() => Promise.resolve({ outcomes: [] }));
      await expect(
        r5.importWorkspaceItems(
          importParams,
          'import-key-lease-req',
          okFallbackImport,
        ),
      ).resolves.toEqual({ outcomes: [] });
      expect(okFallbackImport).toHaveBeenCalledTimes(1);
    } finally {
      store.dispose();
    }
  });

  it('persists the kept daemon selection when keepDaemonSelection wins during reconcile', async () => {
    const store1 = createDaemonWorkspaceContextStore({ dataRoot });
    try {
      await store1.syncAccount({
        accountId: 'acct-a',
        organizations: [{ id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' }],
        organizationProjectsAvailable: true,
      });
      await store1.set({ kind: 'organization', organizationId: ACME_ORG_ID });
      await store1.set({ kind: 'personal' }, 1);
      await store1.set(
        { kind: 'organization', organizationId: ACME_ORG_ID },
        2,
      );
      expect(await store1.get()).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 3,
      });

      // Simulate a stale local fallback write on disk (Personal at rev 2) while
      // the surviving daemon holds Acme at rev 3, then reconcile with revisionFloor 4.
      writeFileSync(
        join(dataRoot, 'workspace-context.json'),
        `${JSON.stringify(
          {
            version: 1,
            byAccount: {
              'acct-a': {
                context: 'personal',
                revision: 2,
              },
            },
          },
          null,
          2,
        )}\n`,
      );

      const reconciled = await store1.syncAccount({
        accountId: 'acct-a',
        organizations: [{ id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' }],
        organizationProjectsAvailable: true,
        reconcile: {
          reloadPersisted: true,
          selection: { context: { kind: 'personal' }, revision: 2 },
          revisionFloor: 4,
        },
      });
      expect(reconciled).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 4,
      });
    } finally {
      store1.dispose();
    }

    // Fresh daemon store after restart must restore the kept Acme selection at rev 4.
    const store2 = createDaemonWorkspaceContextStore({ dataRoot });
    try {
      const restored = await store2.syncAccount({
        accountId: 'acct-a',
        organizations: [{ id: ACME_ORG_ID, name: 'Acme', role: 'OWNER' }],
        organizationProjectsAvailable: true,
      });
      expect(restored).toMatchObject({
        context: { kind: 'organization', organizationId: ACME_ORG_ID },
        revision: 4,
      });
    } finally {
      store2.dispose();
    }
  });

  it('batches inline attachment imports by cumulative raw byte budget so messages stay below frame limits', async () => {
    jest
      .spyOn(DaemonWorkspaceItemsRoute, 'selectDaemonWorkspaceItems')
      .mockReturnValue(true);
    const twoMiB = Buffer.alloc(2 * 1024 * 1024, 0x61);
    const files = ['a.bin', 'b.bin', 'c.bin'].map((name) => {
      const filePath = join(dataRoot, name);
      writeFileSync(filePath, twoMiB);
      return filePath;
    });

    const batches: CoreWorkspaceItemImportParams['sources'][] = [];
    const dispatcher: WorkspaceItemsDispatcher = {
      query: () => Promise.reject(new Error('unexpected query')),
      instruction: ((name: string, params: unknown) => {
        if (name !== 'core.workspace.item.import') {
          return Promise.reject(new Error(`unexpected instruction ${name}`));
        }
        const typed = params as CoreWorkspaceItemImportParams;
        batches.push(typed.sources);
        const outcomes = typed.sources.map((source) => {
          if (source.kind !== 'inline') {
            throw new Error(`expected inline source, got ${source.kind}`);
          }
          const itemId = encodeStoredWorkspaceItemId({
            workspaceId: typed.workspaceId,
            worktreeId: typed.worktreeId,
            kind: 'attachment',
            name: source.filename,
          });
          return {
            status: 'imported' as const,
            item: {
              itemId: itemId ?? `attachment:proj-1@wt-1:${source.filename}`,
              workspaceId: typed.workspaceId,
              worktreeId: typed.worktreeId,
              kind: 'attachment' as const,
              title: source.filename,
              content: null,
              artifactId: null,
              mediaType: null,
              sizeBytes: Buffer.from(source.dataBase64, 'base64').byteLength,
              origin: {},
              revision: 0,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          };
        });
        return Promise.resolve({ outcomes });
      }) as WorkspaceItemsDispatcher['instruction'],
    };

    const imported = await importAttachmentsForIpc(
      dispatcher,
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: [],
      },
      {
        scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        filePaths: files,
        clipboardItems: [],
      },
    );

    expect(imported.map((item) => item.filename)).toEqual([
      'a.bin',
      'b.bin',
      'c.bin',
    ]);
    expect(batches.length).toBe(2);
    for (const batch of batches) {
      const batchBytes = batch.reduce(
        (sum, source) =>
          sum +
          (source.kind === 'inline'
            ? Buffer.from(source.dataBase64, 'base64').byteLength
            : 0),
        0,
      );
      expect(batchBytes).toBeLessThanOrEqual(
        CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES,
      );
    }
  });
});

describe('workspace attachment writes fail closed on daemon outage (CAN-9913 PR 7.11x)', () => {
  const IMPORT = 'core.workspace.item.import';
  const DELETE = 'core.workspace.item.delete';
  const importParams: CoreWorkspaceItemImportParams = {
    workspaceId: 'proj-1',
    worktreeId: 'wt-1',
    kind: 'attachment',
    sources: [
      {
        kind: 'inline',
        filename: 'photo.png',
        dataBase64: Buffer.from('png').toString('base64'),
      },
    ],
  };
  const itemId = encodeStoredWorkspaceItemId({
    workspaceId: 'proj-1',
    worktreeId: 'wt-1',
    kind: 'attachment',
    name: 'photo.png',
  });
  if (itemId === null) throw new Error('Expected encoded attachment ID.');
  const deleteParams: CoreWorkspaceItemDeleteParams = {
    itemId,
    expectedRevision: 1,
  };
  const GET = 'core.workspace.item.get';
  const LIST = 'core.workspace.item.list';
  const listParams: CoreWorkspaceItemListParams = {
    workspaceId: 'proj-1',
    worktreeId: 'wt-1',
    kinds: ['attachment'],
    cursor: null,
    limit: 50,
  };
  const leaseRequired = (): CanopyClientError =>
    new CanopyClientError({
      kind: 'not_found',
      message: DAEMON_LEASE_REQUIRED_MESSAGE,
      retry: { kind: 'never' },
    });

  type Outage =
    | 'latched'
    | 'host_unavailable'
    | 'start_failed'
    | 'connection_lost'
    | 'lease_lapsed';
  const OUTAGES: readonly Outage[] = [
    'latched',
    'host_unavailable',
    'start_failed',
    'connection_lost',
    'lease_lapsed',
  ];

  function harness(options: {
    readonly failClosed?: boolean;
    readonly platform?: 'darwin' | 'linux' | 'win32' | null;
    readonly outage?: Outage;
    readonly disconnected?: boolean;
    readonly advertised?: (operation: string) => boolean;
    readonly instruction?: (name: string) => Promise<unknown>;
    readonly query?: () => Promise<unknown>;
  }): {
    readonly route: ReturnType<typeof createDaemonWorkspaceItemsRoute>;
    readonly getSession: jest.Mock;
    readonly session: DaemonWorkspaceItemsSession;
    readonly instruction: jest.Mock;
    readonly query: jest.Mock;
  } {
    const { outage } = options;
    const instruction = jest.fn();
    instruction.mockImplementation((name: string) =>
      outage === 'lease_lapsed'
        ? Promise.reject(leaseRequired())
        : options.instruction
          ? options.instruction(name)
          : Promise.resolve(
              name === IMPORT ? { outcomes: [] } : { deleted: true },
            ),
    );
    // Attachment reads answer like writes: a lapsed lease refuses them.
    const query = jest.fn((name: string) =>
      name !== GET && name !== LIST
        ? undefined
        : outage === 'lease_lapsed'
          ? Promise.reject(leaseRequired())
          : options.query
            ? options.query()
            : Promise.resolve({ items: [], nextCursor: null }),
    );
    const client: DaemonWorkspaceItemsClient = {
      signal: options.disconnected
        ? AbortSignal.abort()
        : new AbortController().signal,
      manifest: {
        has: (_kind: string, operation: string): boolean =>
          options.advertised ? options.advertised(operation) : true,
      },
      query: query as unknown as DaemonWorkspaceItemsClient['query'],
      instruction,
      openStream: jest.fn(() => Promise.reject(new Error('no stream'))),
    };
    const session: DaemonWorkspaceItemsSession = {
      signal: client.signal,
      client,
      lease: { register: () => (): void => undefined },
    };
    const getSession = jest.fn(() =>
      outage === 'start_failed' || outage === 'connection_lost'
        ? Promise.reject(markUnreachable(new Error('dial'), outage))
        : Promise.resolve(session),
    );
    const route = createDaemonWorkspaceItemsRoute({
      platform: () =>
        options.platform === undefined ? 'linux' : options.platform,
      isLatched: () => outage === 'latched',
      noteFallback: jest.fn(),
      setConsumerEnabled: () => undefined,
      getFilesContext: () =>
        outage === 'host_unavailable'
          ? Promise.reject(new Error('no host'))
          : Promise.resolve({ authorityId: 'local' }),
      getSession,
      onLeaseActive: () => (): void => undefined,
      ...(options.failClosed === undefined
        ? {}
        : { failClosed: options.failClosed }),
    });
    return { route, getSession, session, instruction, query };
  }

  const unavailable = (
    reason: string,
    idempotencyKey?: string,
  ): Record<string, unknown> => ({
    payload: {
      kind: 'unavailable',
      message: 'The background service is unavailable. Try again.',
      details:
        idempotencyKey === undefined ? { reason } : { idempotencyKey, reason },
      retry: {
        kind:
          idempotencyKey === undefined
            ? 'same_request'
            : 'same_idempotency_key',
      },
    },
  });

  describe.each(['darwin', 'linux', 'win32'] as const)('on %s', (platform) => {
    it('keeps the platform selected (win32 stays on)', () => {
      expect(DAEMON_WORKSPACE_ITEMS_PLATFORMS[platform]).toBe(true);
    });

    it.each(OUTAGES)(
      'workspace-items:import-attachments and worktree:import-attachments refuse %s without a local write',
      async (outage) => {
        const { route, instruction } = harness({
          failClosed: true,
          platform,
          outage,
        });
        const inProcess = jest.fn(() => Promise.resolve({ outcomes: [] }));
        const refusal = route
          .importWorkspaceItems(importParams, 'import-key', inProcess)
          .catch((error: unknown) => error);
        await expect(refusal).resolves.toBeInstanceOf(CanopyOperationError);
        await expect(refusal).resolves.toMatchObject(
          unavailable(outage, 'import-key'),
        );
        await expect(refusal).resolves.not.toHaveProperty('payload.code');
        expect(inProcess).not.toHaveBeenCalled();
        expect(instruction).toHaveBeenCalledTimes(
          outage === 'lease_lapsed' ? 1 : 0,
        );
      },
    );

    it.each(OUTAGES)(
      'workspace-items:delete-attachment refuses %s without a local write',
      async (outage) => {
        const { route, instruction } = harness({
          failClosed: true,
          platform,
          outage,
        });
        const inProcess = jest.fn(() =>
          Promise.resolve({ deleted: true } as const),
        );
        const refusal = route
          .deleteWorkspaceItem(deleteParams, 'delete-key', inProcess)
          .catch((error: unknown) => error);
        await expect(refusal).resolves.toBeInstanceOf(CanopyOperationError);
        await expect(refusal).resolves.toMatchObject(
          unavailable(outage, 'delete-key'),
        );
        await expect(refusal).resolves.not.toHaveProperty('payload.code');
        expect(inProcess).not.toHaveBeenCalled();
        expect(instruction).toHaveBeenCalledTimes(
          outage === 'lease_lapsed' ? 1 : 0,
        );
      },
    );

    it.each(OUTAGES)(
      'attachment get and list (workspace-items:list-attachments) refuse %s without a local read',
      async (outage) => {
        const { route, query } = harness({
          failClosed: true,
          platform,
          outage,
        });
        const inProcess = jest.fn();
        for (const read of [
          route.getWorkspaceItem({ itemId }, inProcess),
          route.listWorkspaceItems(listParams, inProcess),
        ]) {
          const refusal = read.catch((error: unknown) => error);
          await expect(refusal).resolves.toBeInstanceOf(CanopyOperationError);
          await expect(refusal).resolves.toMatchObject(unavailable(outage));
          await expect(refusal).resolves.not.toHaveProperty('payload.code');
        }
        expect(inProcess).not.toHaveBeenCalled();
        expect(query).toHaveBeenCalledTimes(outage === 'lease_lapsed' ? 2 : 0);
      },
    );

    it('attachment get and list refuse a connection lost under the read', async () => {
      const { route, query } = harness({
        failClosed: true,
        platform,
        query: () =>
          Promise.reject(
            markUnreachable(new Error('socket closed'), 'connection_lost'),
          ),
      });
      const inProcess = jest.fn();
      await expect(
        route.getWorkspaceItem({ itemId }, inProcess),
      ).rejects.toMatchObject(unavailable('connection_lost'));
      await expect(
        route.listWorkspaceItems(listParams, inProcess),
      ).rejects.toMatchObject(unavailable('connection_lost'));
      expect(inProcess).not.toHaveBeenCalled();
      expect(query).toHaveBeenCalledTimes(2);
    });
  });

  it('refuses a session already closed before either send', async () => {
    const { route, instruction } = harness({
      failClosed: true,
      disconnected: true,
    });
    const inProcess = jest.fn();
    await expect(
      route.importWorkspaceItems(importParams, 'k', inProcess),
    ).rejects.toMatchObject(unavailable('connection_lost', 'k'));
    await expect(
      route.deleteWorkspaceItem(deleteParams, 'k', inProcess),
    ).rejects.toMatchObject(unavailable('connection_lost', 'k'));
    await expect(
      route.getWorkspaceItem({ itemId }, inProcess),
    ).rejects.toMatchObject(unavailable('connection_lost'));
    await expect(
      route.listWorkspaceItems(listParams, inProcess),
    ).rejects.toMatchObject(unavailable('connection_lost'));
    expect(inProcess).not.toHaveBeenCalled();
    expect(instruction).not.toHaveBeenCalled();
  });

  it('asks for the same request when the caller sent no key', async () => {
    const { route } = harness({ failClosed: true, outage: 'latched' });
    const inProcess = jest.fn();
    await expect(
      route.importWorkspaceItems(importParams, undefined, inProcess),
    ).rejects.toMatchObject(unavailable('latched'));
    await expect(
      route.deleteWorkspaceItem(deleteParams, undefined, inProcess),
    ).rejects.toMatchObject(unavailable('latched'));
    expect(inProcess).not.toHaveBeenCalled();
  });

  it.each(['core.workspace.item.upsert', DELETE] as const)(
    'honors the deadline and reports an unknown outcome only after forwarding %s',
    async (operation) => {
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      const controller = new AbortController();
      const { route, instruction, getSession, session } = harness({
        failClosed: true,
      });
      const { instructions } =
        DaemonWorkspaceItemsRoute.withDaemonWorkspaceItems(
          {
            queries: { [GET]: jest.fn(), [LIST]: jest.fn() },
            instructions: {
              [IMPORT]: jest.fn(),
              [DELETE]: jest.fn(),
              'core.workspace.item.upsert': jest.fn(),
            },
          },
          { classify: () => 'code', isInvalidScope: () => false },
          route,
        );
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: {},
          instructions: CORE_WORKSPACE_ITEM_INSTRUCTIONS,
          streams: {},
        },
        handlers: { queries: {}, instructions, streams: {} },
      });
      const params:
        | CoreWorkspaceItemUpsertParams
        | CoreWorkspaceItemDeleteParams =
        operation === DELETE
          ? { itemId: 'note:proj-1:plan', expectedRevision: 1 }
          : {
              workspaceId: 'proj-1',
              worktreeId: null,
              kind: 'prompt',
              title: 'Plan',
              content: 'Draft',
              itemId: null,
              artifactId: null,
              expectedRevision: null,
              originWorktreeId: null,
            };
      const deadlineAt = new Date(now + 60000).toISOString();
      const send = (
        idempotencyKey: string,
        signal = controller.signal,
      ): Promise<unknown> =>
        dispatcher.instruction(operation, params, {
          caller: {
            ...localCaller({ id: 7 }),
            grants: [CORE_WORKSPACE_ITEM_GRANTS.write],
          },
          metadata: { idempotencyKey, deadlineAt },
          signal,
        });
      try {
        const acquiring = Promise.withResolvers<void>();
        const held = Promise.withResolvers<DaemonWorkspaceItemsSession>();
        getSession.mockImplementationOnce(() => {
          acquiring.resolve();
          return held.promise;
        });
        const cancelled = new AbortController();
        const pending = send('cancelled', cancelled.signal);
        await acquiring.promise;
        cancelled.abort();
        held.resolve(session);
        await expect(pending).rejects.toMatchObject({
          payload: { kind: 'cancelled' },
        });
        // The dispatcher can answer the abort before the handler resumes.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(instruction).not.toHaveBeenCalled();

        // Session setup consumes the remaining time without firing the timer.
        getSession.mockImplementationOnce(() => {
          clock.mockReturnValue(Date.parse(deadlineAt));
          return Promise.resolve(session);
        });
        await expect(send('expired')).rejects.toMatchObject({
          payload: { kind: 'deadline_exceeded' },
        });
        expect(instruction).not.toHaveBeenCalled();

        clock.mockReturnValue(now);
        instruction.mockImplementationOnce(
          (_name, _params, options: CanopyClientInstructionOptions) => {
            options.markDispatched?.();
            controller.abort();
            return Promise.reject(new Error('Reply lost'));
          },
        );
        await expect(send('sent')).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            message: 'The outcome is unknown.',
            retry: { kind: 'never' },
          },
        });
        expect(instruction).toHaveBeenCalledWith(
          operation,
          params,
          expect.objectContaining({
            metadata: { idempotencyKey: 'sent', deadlineAt },
          }),
        );
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('fails closed through the window registration and keeps other callers in process', async () => {
    // proj-1 is a code workspace; its notes and prompts are the daemon's.
    const scopes: CoreWorkspaceItemScopeHost = {
      classify: () => 'code',
      isInvalidScope: () => false,
    };
    const healthSpy = jest
      .spyOn(
        jest
          .requireActual<typeof DaemonHealth>('../electron-daemon-health')
          .getElectronDaemonHealth(),
        'isLatched',
      )
      .mockReturnValue(true);
    try {
      const inProcessImport = jest.fn(() => Promise.resolve({ outcomes: [] }));
      const inProcessDelete = jest.fn(() =>
        Promise.resolve({ deleted: true } as const),
      );
      const inProcessGet = jest.fn(() => Promise.resolve({ local: true }));
      const inProcessList = jest.fn(() =>
        Promise.resolve({ items: [], nextCursor: null }),
      );
      const inProcessUpsert = jest.fn();
      const wrapped = DaemonWorkspaceItemsRoute.withDaemonWorkspaceItems(
        {
          queries: {
            [GET]: inProcessGet as never,
            [LIST]: inProcessList,
          },
          instructions: {
            [IMPORT]: inProcessImport,
            'core.workspace.item.upsert': inProcessUpsert,
            [DELETE]: inProcessDelete,
          },
        },
        scopes,
      );
      const context = (
        caller: CanopyCallerDescriptor,
      ): Parameters<(typeof wrapped.instructions)[typeof IMPORT]>[1] => ({
        requestId: 'item-write',
        signal: new AbortController().signal,
        caller,
        metadata: { idempotencyKey: 'win-key' },
      });
      const windowCaller = localCaller({ id: 7 });
      const relayCaller = {
        ...windowCaller,
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:main-1',
      };
      // A latch must not divert IPC imports to local host handles before routing.
      const dispatch = jest.fn();
      dispatch.mockImplementation(
        (name: string, params: CoreWorkspaceItemImportParams) => {
          expect(name).toBe(IMPORT);
          return wrapped.instructions[IMPORT](params, context(windowCaller));
        },
      );
      await expect(
        importAttachmentsForIpc(
          { query: jest.fn(), instruction: dispatch },
          windowCaller,
          {
            scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
            filePaths: [],
            clipboardItems: [
              { filename: 'photo.png', data: Buffer.from('png') },
            ],
          },
        ),
      ).rejects.toMatchObject(unavailable('latched', 'win-key'));
      for (const caller of [windowCaller, relayCaller]) {
        await expect(
          wrapped.instructions[IMPORT](importParams, context(caller)),
        ).rejects.toMatchObject(unavailable('latched', 'win-key'));
        await expect(
          wrapped.instructions[DELETE](deleteParams, context(caller)),
        ).rejects.toMatchObject(unavailable('latched', 'win-key'));
        await expect(
          wrapped.queries[GET]({ itemId }, context(caller)),
        ).rejects.toMatchObject(unavailable('latched'));
        await expect(
          wrapped.queries[LIST](listParams, context(caller)),
        ).rejects.toMatchObject(unavailable('latched'));
      }
      expect(inProcessImport).not.toHaveBeenCalled();
      expect(inProcessDelete).not.toHaveBeenCalled();
      expect(inProcessGet).not.toHaveBeenCalled();
      expect(inProcessList).not.toHaveBeenCalled();
      // A code workspace's notes and prompts are the daemon's alone
      // (CAN-9912): every caller's request refuses rather than run in process.
      const remoteCaller = bridgeCaller({ id: 3 }, 'phone-1');
      const agentCaller = PIPELINE_DEFINITION_AGENT_CALLER;
      const noteId = encodeStoredWorkspaceItemId({
        workspaceId: 'proj-1',
        worktreeId: null,
        kind: 'note',
        name: 'plan',
      });
      if (noteId === null) throw new Error('Expected encoded note ID.');
      for (const caller of [
        windowCaller,
        relayCaller,
        remoteCaller,
        agentCaller,
      ]) {
        await expect(
          wrapped.queries[LIST](
            { ...listParams, worktreeId: null, kinds: ['note'] },
            context(caller),
          ),
        ).rejects.toMatchObject(unavailable('latched'));
        await expect(
          wrapped.queries[GET]({ itemId: noteId }, context(caller)),
        ).rejects.toMatchObject(unavailable('latched'));
        await expect(
          wrapped.instructions['core.workspace.item.upsert'](
            {
              itemId: null,
              workspaceId: 'proj-1',
              worktreeId: null,
              kind: 'prompt',
              title: 'Plan',
              content: 'Body',
              artifactId: null,
              expectedRevision: null,
              originWorktreeId: null,
            },
            context(caller),
          ),
        ).rejects.toMatchObject(unavailable('latched', 'win-key'));
        await expect(
          wrapped.instructions[DELETE](
            { itemId: noteId, expectedRevision: 1 },
            context(caller),
          ),
        ).rejects.toMatchObject(unavailable('latched', 'win-key'));
      }
      expect(inProcessList).not.toHaveBeenCalled();
      expect(inProcessGet).not.toHaveBeenCalled();
      expect(inProcessUpsert).not.toHaveBeenCalled();
      expect(inProcessDelete).not.toHaveBeenCalled();

      // Cowork promoted-attachment rollback is the daemon's alone (CAN-4735 / CAN-9912 S1):
      // fails closed on a latched daemon with no in-process fallback.
      await expect(
        DaemonWorkspaceItemsRoute.rollbackPromotedAttachmentsInDaemon({
          workspaceId: 'cowork-org-11111111-2222-3333-4444-555555555555',
          receipts: [
            {
              filename: 'shot.png',
              sizeBytes: 4,
              createdAt: '2026-12-18T10:00:00.000Z',
            },
          ],
        }),
      ).rejects.toMatchObject(unavailable('latched'));

      // Remote Control bridge and agent callers never take the attachment route.
      const itemImport = {
        ...importParams,
        sources: [{ kind: 'item' as const, itemId: deleteParams.itemId }],
      };
      for (const caller of [remoteCaller, agentCaller]) {
        await expect(
          wrapped.instructions[IMPORT](itemImport, context(caller)),
        ).resolves.toEqual({ outcomes: [] });
        await expect(
          wrapped.instructions[DELETE](deleteParams, context(caller)),
        ).resolves.toEqual({ deleted: true });
        await expect(
          wrapped.queries[GET]({ itemId }, context(caller)),
        ).resolves.toEqual({ local: true });
        await expect(
          wrapped.queries[LIST](listParams, context(caller)),
        ).resolves.toEqual({ items: [], nextCursor: null });
      }
      expect(inProcessImport).toHaveBeenCalledTimes(2);
      expect(inProcessDelete).toHaveBeenCalledTimes(2);
      expect(inProcessGet).toHaveBeenCalledTimes(2);
      expect(inProcessList).toHaveBeenCalledTimes(2);
    } finally {
      healthSpy.mockRestore();
    }
  });

  describe.each(['darwin', 'linux', 'win32'] as const)(
    'a multi-batch import interrupted after a confirmed batch on %s',
    (platform) => {
      it.each(['lease_lapsed', 'start_failed'] as const)(
        'a retry after %s on batch 2 replays batch 1 instead of importing copies',
        async (outage) => {
          const h = harness({ failClosed: true, platform });
          // Sends the daemon answers before the outage starts.
          let budget = 1;
          const session = (await h.getSession()) as DaemonWorkspaceItemsSession;
          h.getSession.mockImplementation(() =>
            outage === 'start_failed' && budget === 0
              ? Promise.reject(markUnreachable(new Error('dial'), outage))
              : Promise.resolve(session),
          );
          // An in-memory daemon with the item replay rule: a repeated key
          // replays its first result, a new key suffixes taken names.
          const stored: string[] = [];
          const replay = new Map<string, { params: string; result: unknown }>();
          const keys: string[] = [];
          h.instruction.mockImplementation(
            (
              name: string,
              params: CoreWorkspaceItemImportParams,
              options: { metadata: { idempotencyKey: string } },
            ) => {
              expect(name).toBe(IMPORT);
              if (budget === 0) return Promise.reject(leaseRequired());
              budget -= 1;
              const key = options.metadata.idempotencyKey;
              keys.push(key);
              const hit = replay.get(key);
              if (hit !== undefined) {
                expect(hit.params).toBe(JSON.stringify(params));
                return Promise.resolve(hit.result);
              }
              const outcomes = params.sources.map((source) => {
                if (source.kind !== 'inline') throw new Error('inline only');
                let title = source.filename;
                for (let n = 2; stored.includes(title); n++)
                  title = `${n}-${source.filename}`;
                stored.push(title);
                return {
                  status: 'imported' as const,
                  item: {
                    itemId: `attachment:proj-1@wt-1:${title}`,
                    workspaceId: params.workspaceId,
                    worktreeId: params.worktreeId,
                    kind: 'attachment' as const,
                    title,
                    content: null,
                    artifactId: null,
                    mediaType: null,
                    sizeBytes: 4,
                    origin: {},
                    revision: 0,
                    createdAt: '2026-01-01T00:00:00.000Z',
                    updatedAt: '2026-01-01T00:00:00.000Z',
                  },
                };
              });
              const result = { outcomes };
              replay.set(key, { params: JSON.stringify(params), result });
              return Promise.resolve(result);
            },
          );
          const inProcess = jest.fn(() => Promise.resolve({ outcomes: [] }));
          const dispatcher: WorkspaceItemsDispatcher = {
            query: () => Promise.reject(new Error('unexpected query')),
            instruction: ((
              name: string,
              params: CoreWorkspaceItemImportParams,
              options: { metadata: { idempotencyKey: string } },
            ) => {
              expect(name).toBe(IMPORT);
              return h.route.importWorkspaceItems(
                params,
                options.metadata.idempotencyKey,
                inProcess,
              );
            }) as WorkspaceItemsDispatcher['instruction'],
          };
          // 101 sources plan two batches: 100 and 1.
          const names = Array.from({ length: 101 }, (_, i) => `f${i}.txt`);
          const request = {
            scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
            filePaths: [],
            clipboardItems: names.map((filename) => ({
              filename,
              data: Buffer.from(filename),
            })),
          };
          const caller = localCaller({ id: 7 });

          await expect(
            importAttachmentsForIpc(dispatcher, caller, request),
          ).rejects.toMatchObject({
            payload: {
              kind: 'unavailable',
              details: { reason: outage },
              retry: { kind: 'same_idempotency_key' },
            },
          });
          // Batch 1 stays confirmed on the daemon; nothing ran in process.
          expect(stored).toEqual(names.slice(0, 100));
          expect(inProcess).not.toHaveBeenCalled();

          budget = Number.POSITIVE_INFINITY;
          const imported = await importAttachmentsForIpc(
            dispatcher,
            caller,
            request,
          );
          expect(imported.map((item) => item.filename)).toEqual(names);
          // The retry replayed batch 1 under its first key: no copies.
          expect(stored).toEqual(names);
          expect(keys[1]).toBe(keys[0]);
          expect(inProcess).not.toHaveBeenCalled();

          // A finished import frees its keys: importing again makes copies.
          await importAttachmentsForIpc(dispatcher, caller, request);
          expect(stored).toHaveLength(202);
          expect(stored).toContain('2-f0.txt');
        },
      );
    },
  );

  describe.each(['darwin', 'linux', 'win32'] as const)(
    'interrupted imports keep retry state per attempt on %s',
    (platform) => {
      // An in-memory daemon with the item replay rule: a repeated key replays
      // its first result, a new key suffixes taken names. `answer` sends are
      // answered; after that every send is refused with `outage`.
      function daemon(outage: 'lease_lapsed' | 'start_failed'): {
        readonly state: {
          answer: number;
          abortAfter: number;
          stored: string[];
        };
        readonly dispatcher: WorkspaceItemsDispatcher;
        readonly inProcess: jest.Mock;
        readonly sessionReady: Promise<void>;
      } {
        const h = harness({ failClosed: true, platform });
        const state = {
          answer: Number.POSITIVE_INFINITY,
          // Sources a send copies before a disconnect aborts the rest.
          abortAfter: Number.POSITIVE_INFINITY,
          stored: [] as string[],
        };
        const replay = new Map<string, { params: string; result: unknown }>();
        let session: DaemonWorkspaceItemsSession | null = null;
        const sessionReady = (
          h.getSession() as Promise<DaemonWorkspaceItemsSession>
        ).then((value) => {
          session = value;
        });
        h.getSession.mockImplementation(() =>
          outage === 'start_failed' && state.answer <= 0
            ? Promise.reject(markUnreachable(new Error('dial'), outage))
            : Promise.resolve(session),
        );
        h.instruction.mockImplementation(
          (
            name: string,
            params: CoreWorkspaceItemImportParams,
            options: { metadata: { idempotencyKey: string } },
          ) => {
            expect(name).toBe(IMPORT);
            if (state.answer <= 0) return Promise.reject(leaseRequired());
            state.answer -= 1;
            const key = options.metadata.idempotencyKey;
            const hit = replay.get(key);
            if (hit !== undefined) {
              expect(hit.params).toBe(JSON.stringify(params));
              return Promise.resolve(hit.result);
            }
            const aborted = state.abortAfter < params.sources.length;
            const outcomes = params.sources.map((source, index) => {
              if (source.kind !== 'inline') throw new Error('inline only');
              if (index >= state.abortAfter)
                return { status: 'notAttempted' as const };
              let title = source.filename;
              for (let n = 2; state.stored.includes(title); n++)
                title = `${n}-${source.filename}`;
              state.stored.push(title);
              return {
                status: 'imported' as const,
                item: {
                  itemId: `attachment:proj-1@wt-1:${title}`,
                  workspaceId: params.workspaceId,
                  worktreeId: params.worktreeId,
                  kind: 'attachment' as const,
                  title,
                  content: null,
                  artifactId: null,
                  mediaType: null,
                  sizeBytes: 4,
                  origin: {},
                  revision: 0,
                  createdAt: '2026-01-01T00:00:00.000Z',
                  updatedAt: '2026-01-01T00:00:00.000Z',
                },
              };
            });
            const result = { outcomes };
            replay.set(key, { params: JSON.stringify(params), result });
            state.abortAfter = Number.POSITIVE_INFINITY;
            // The copies landed and the key holds them; the reply is lost.
            if (aborted) return Promise.reject(leaseRequired());
            return Promise.resolve(result);
          },
        );
        const inProcess = jest.fn(() => Promise.resolve({ outcomes: [] }));
        const dispatcher: WorkspaceItemsDispatcher = {
          query: () => Promise.reject(new Error('unexpected query')),
          instruction: ((
            name: string,
            params: CoreWorkspaceItemImportParams,
            options: { metadata: { idempotencyKey: string } },
          ) => {
            expect(name).toBe(IMPORT);
            return h.route.importWorkspaceItems(
              params,
              options.metadata.idempotencyKey,
              inProcess,
            );
          }) as WorkspaceItemsDispatcher['instruction'],
        };
        return { state, dispatcher, inProcess, sessionReady };
      }
      const requestOf = (
        names: readonly string[],
      ): Parameters<typeof importAttachmentsForIpc>[2] => ({
        scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        filePaths: [],
        clipboardItems: names.map((filename) => ({
          filename,
          data: Buffer.from(filename),
        })),
      });
      const refused = (outage: string): Record<string, unknown> => ({
        payload: {
          kind: 'unavailable',
          details: { reason: outage },
          retry: { kind: 'same_idempotency_key' },
        },
      });

      it.each(['lease_lapsed', 'start_failed'] as const)(
        'two concurrent imports interrupted by %s each replay only their own batches',
        async (outage) => {
          const d = daemon(outage);
          await d.sessionReady;
          const caller = localCaller({ id: 7 });
          // 101 sources plan two batches: 100 and 1.
          const names = Array.from({ length: 101 }, (_, i) => `f${i}.txt`);
          const request = requestOf(names);
          const both = (): Promise<
            PromiseSettledResult<
              Awaited<ReturnType<typeof importAttachmentsForIpc>>
            >[]
          > =>
            Promise.allSettled([
              importAttachmentsForIpc(d.dispatcher, caller, request),
              importAttachmentsForIpc(d.dispatcher, caller, request),
            ]);

          // Both first batches land, both second batches are refused.
          d.state.answer = 2;
          for (const result of await both()) {
            expect(result.status).toBe('rejected');
            if (result.status === 'rejected')
              expect(result.reason).toMatchObject(refused(outage));
          }
          expect(d.state.stored).toHaveLength(200);

          // A repeated outage keeps each attempt's confirmed progress.
          d.state.answer = 0;
          for (const result of await both())
            expect(result.status).toBe('rejected');
          expect(d.state.stored).toHaveLength(200);

          d.state.answer = Number.POSITIVE_INFINITY;
          for (const result of await both()) {
            expect(result.status).toBe('fulfilled');
            if (result.status === 'fulfilled')
              expect(result.value).toHaveLength(101);
          }
          // Two imports of 101 files: each name once plus one copy, no more.
          expect(d.state.stored).toHaveLength(202);
          expect(new Set(d.state.stored).size).toBe(202);
          expect(d.state.stored.filter((t) => t.startsWith('3-'))).toEqual([]);
          expect(d.inProcess).not.toHaveBeenCalled();
        },
      );

      it.each(['lease_lapsed', 'start_failed'] as const)(
        'a retry after %s that replays a partly attempted batch imports the rest',
        async (outage) => {
          const d = daemon(outage);
          await d.sessionReady;
          const caller = localCaller({ id: 7 });
          const names = ['a.txt', 'b.txt', 'c.txt'];
          const request = requestOf(names);

          // A disconnect lands a.txt, leaves b and c unattempted, and loses
          // the reply.
          d.state.abortAfter = 1;
          await expect(
            importAttachmentsForIpc(d.dispatcher, caller, request),
          ).rejects.toMatchObject(refused('lease_lapsed'));
          expect(d.state.stored).toEqual(['a.txt']);

          // The retry replays a.txt and must not drop b.txt and c.txt.
          const imported = await importAttachmentsForIpc(
            d.dispatcher,
            caller,
            request,
          );
          expect(imported.map((item) => item.filename)).toEqual(names);
          expect(d.state.stored).toEqual(names);
          expect(d.inProcess).not.toHaveBeenCalled();
        },
      );

      describe.each([
        ['in reverse order', true],
        ['in the same order', false],
      ] as const)(
        'overlapping interrupted imports retried %s',
        (_order, reverse) => {
          it.each(['lease_lapsed', 'start_failed'] as const)(
            'after %s each replay only their own confirmed batches',
            async (outage) => {
              const d = daemon(outage);
              await d.sessionReady;
              const caller = localCaller({ id: 7 });
              // 201 sources plan three batches: 100, 100 and 1. Both imports
              // share the first batch and differ after it.
              const first = Array.from({ length: 100 }, (_, i) => `f${i}.txt`);
              const tail = (prefix: string): string[] =>
                Array.from(
                  { length: 101 },
                  (_, i) => `${prefix}${i + 100}.txt`,
                );
              const a = requestOf([...first, ...tail('a')]);
              const b = requestOf([...first, ...tail('b')]);

              // Each import lands two batches, then its third is refused.
              for (const request of [a, b]) {
                d.state.answer = 2;
                await expect(
                  importAttachmentsForIpc(d.dispatcher, caller, request),
                ).rejects.toMatchObject(refused(outage));
              }
              const confirmed = [
                ...first,
                ...tail('a').slice(0, 100),
                ...first.map((name) => `2-${name}`),
                ...tail('b').slice(0, 100),
              ];

              d.state.answer = Number.POSITIVE_INFINITY;
              for (const request of reverse ? [b, a] : [a, b]) {
                const imported = await importAttachmentsForIpc(
                  d.dispatcher,
                  caller,
                  request,
                );
                expect(imported).toHaveLength(201);
              }
              // Only each import's unsent last file is new: 402 writes.
              expect(d.state.stored).toHaveLength(402);
              expect(d.state.stored.slice(0, 400)).toEqual(confirmed);
              expect([...d.state.stored.slice(400)].sort()).toEqual([
                'a200.txt',
                'b200.txt',
              ]);
              expect(new Set(d.state.stored).size).toBe(402);
              expect(d.inProcess).not.toHaveBeenCalled();
            },
          );
        },
      );
    },
  );

  describe('positive controls', () => {
    it.each(OUTAGES)(
      'without failClosed a %s write still runs in process',
      async (outage) => {
        const { route } = harness({ outage });
        const inImport = jest.fn(() => Promise.resolve({ outcomes: [] }));
        const inDelete = jest.fn(() =>
          Promise.resolve({ deleted: true } as const),
        );
        await expect(
          route.importWorkspaceItems(importParams, 'k', inImport),
        ).resolves.toEqual({ outcomes: [] });
        await expect(
          route.deleteWorkspaceItem(deleteParams, 'k', inDelete),
        ).resolves.toEqual({ deleted: true });
        expect(inImport).toHaveBeenCalledTimes(1);
        expect(inDelete).toHaveBeenCalledTimes(1);
        const inRead = jest.fn(() => Promise.resolve({ local: true }));
        await route.getWorkspaceItem({ itemId }, inRead as never);
        await route.listWorkspaceItems(listParams, inRead as never);
        expect(inRead).toHaveBeenCalledTimes(2);
      },
    );

    it('an unselected host keeps both writes in process', async () => {
      const { route, getSession } = harness({
        failClosed: true,
        platform: null,
        outage: 'latched',
      });
      const inImport = jest.fn(() => Promise.resolve({ outcomes: [] }));
      const inDelete = jest.fn(() =>
        Promise.resolve({ deleted: true } as const),
      );
      await route.importWorkspaceItems(importParams, 'k', inImport);
      await route.deleteWorkspaceItem(deleteParams, 'k', inDelete);
      expect(inImport).toHaveBeenCalledTimes(1);
      expect(inDelete).toHaveBeenCalledTimes(1);
      expect(getSession).not.toHaveBeenCalled();
    });

    it('a daemon that does not advertise the import or the peer marker keeps the write in process', async () => {
      const { route, instruction } = harness({
        failClosed: true,
        advertised: (operation) =>
          operation !== IMPORT && operation !== 'core.workspace.context.get',
      });
      const inImport = jest.fn(() => Promise.resolve({ outcomes: [] }));
      const inDelete = jest.fn(() =>
        Promise.resolve({ deleted: true } as const),
      );
      await route.importWorkspaceItems(importParams, 'k', inImport);
      await route.deleteWorkspaceItem(deleteParams, 'k', inDelete);
      expect(inImport).toHaveBeenCalledTimes(1);
      expect(inDelete).toHaveBeenCalledTimes(1);
      expect(instruction).not.toHaveBeenCalled();
    });

    it('an unadvertised-operation refusal before dispatch keeps the delete in process', async () => {
      const { route, instruction } = harness({
        failClosed: true,
        advertised: (operation) => operation !== DELETE,
        instruction: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'capability_unavailable',
              message: `${DELETE} is not available on this connection.`,
              retry: { kind: 'never' },
            }),
          ),
      });
      const inDelete = jest.fn(() =>
        Promise.resolve({ deleted: true } as const),
      );
      await expect(
        route.deleteWorkspaceItem(deleteParams, 'k', inDelete),
      ).resolves.toEqual({ deleted: true });
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(inDelete).toHaveBeenCalledTimes(1);
    });

    it('typed refusals and post-send import outcomes are unchanged', async () => {
      const conflict = {
        kind: 'conflict' as const,
        code: 'core.workspace.item.revisionConflict' as const,
        message: 'Revision conflict.',
        retry: { kind: 'never' as const },
      };
      const typed = harness({
        failClosed: true,
        instruction: () => Promise.reject(new CanopyClientError(conflict)),
      });
      const inProcess = jest.fn();
      await expect(
        typed.route.deleteWorkspaceItem(deleteParams, 'k', inProcess),
      ).rejects.toMatchObject({ payload: conflict });
      await expect(
        typed.route.importWorkspaceItems(importParams, 'k', inProcess),
      ).rejects.toMatchObject({ payload: conflict });

      const lost = harness({
        failClosed: true,
        instruction: () =>
          Promise.reject(
            markUnreachable(new Error('socket closed'), 'connection_lost'),
          ),
      });
      const lostImport = lost.route.importWorkspaceItems(
        importParams,
        'k',
        inProcess,
      );
      await expect(lostImport).rejects.toThrow('may have completed');
      await expect(lostImport).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { idempotencyKey: 'k' },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(inProcess).not.toHaveBeenCalled();
      // A delete that lost its reply still follows its original recovery path.
      const recoverDelete = jest.fn(() =>
        Promise.resolve({ deleted: true } as const),
      );
      await lost.route.deleteWorkspaceItem(deleteParams, 'k', recoverDelete);
      expect(recoverDelete).toHaveBeenCalledTimes(1);
    });

    it('a healthy daemon answers both writes', async () => {
      const { route, instruction } = harness({ failClosed: true });
      const inProcess = jest.fn();
      await expect(
        route.importWorkspaceItems(importParams, 'k', inProcess),
      ).resolves.toEqual({ outcomes: [] });
      await expect(
        route.deleteWorkspaceItem(deleteParams, 'k', inProcess),
      ).resolves.toEqual({ deleted: true });
      const options = { metadata: { idempotencyKey: 'k' } };
      expect(instruction).toHaveBeenCalledTimes(2);
      expect(instruction).toHaveBeenNthCalledWith(
        1,
        IMPORT,
        importParams,
        options,
      );
      expect(instruction).toHaveBeenNthCalledWith(
        2,
        DELETE,
        deleteParams,
        options,
      );
      expect(inProcess).not.toHaveBeenCalled();
    });
  });
});

describe("a window's conversion to single-repo on the daemon route (CAN-9912)", () => {
  const TYPE_CONVERT = 'core.workspace.type.convert';
  const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>();
  const session = jest.fn<Promise<DaemonWorkspaceTypeConvertClient>, []>();
  let offered = true;
  /** False: the daemon offers the conversion but no peer-only write. */
  let peer = true;
  let unregister: () => void = () => undefined;

  function register(
    overrides: Partial<
      Parameters<typeof createDaemonWorkspaceTypeConvertRoute>[0]
    > = {},
  ): void {
    unregister();
    unregister = registerDaemonWorkspaceTypeConvertRoute(
      createDaemonWorkspaceTypeConvertRoute({
        platform: 'linux',
        session,
        unreachableReason: (error) =>
          error instanceof Error && error.message === 'unreachable'
            ? 'connection_lost'
            : null,
        ...overrides,
      }),
    );
  }

  beforeEach(() => {
    offered = true;
    peer = true;
    instruction.mockReset();
    session.mockReset().mockImplementation(() =>
      Promise.resolve({
        instruction,
        signal: new AbortController().signal,
        manifest: {
          has: (kind: string, name: string): boolean =>
            offered &&
            kind === 'operations' &&
            (name === TYPE_CONVERT ||
              (name === 'core.worktree.hooks.setPaused' && peer)),
        },
      } as unknown as DaemonWorkspaceTypeConvertClient),
    );
    register();
  });
  afterEach(() => unregister());

  const window = (): ReturnType<typeof localCaller> =>
    localCaller(new FakeSender(7));

  it('C1 selects macOS, Linux and Windows, whose spawns now prove the peer the daemon requires (CAN-9905)', () => {
    expect(DAEMON_WORKSPACE_TYPE_CONVERT_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it("C2 sends the window's conversion once, keyed, and answers the daemon's decision", async () => {
    instruction.mockResolvedValue({
      workspaceId: 'golden-ws',
      kind: 'single_repo',
    });
    await expect(
      routeWorkspaceSingleRepoConversion('golden-ws', window()),
    ).resolves.toBe(true);
    expect(instruction).toHaveBeenCalledTimes(1);
    const [operation, params, options] = instruction.mock.calls[0] ?? [];
    expect(operation).toBe(TYPE_CONVERT);
    expect(params).toMatchObject({
      workspaceId: 'golden-ws',
      targetKind: 'single_repo',
    });
    const key = (options as { metadata: { idempotencyKey: string } }).metadata
      .idempotencyKey;
    expect((params as { _meta: { idempotencyKey: string } })._meta).toEqual({
      idempotencyKey: key,
    });
  });

  it('C3 keeps it in process on an unknown platform, a daemon that does not offer it, or a session that is no proven peer, never sending', async () => {
    register({ platform: null });
    await expect(
      routeWorkspaceSingleRepoConversion('golden-ws', window()),
    ).resolves.toBe(false);
    expect(session).not.toHaveBeenCalled();
    register();
    offered = false;
    await expect(
      routeWorkspaceSingleRepoConversion('golden-ws', window()),
    ).resolves.toBe(false);
    // Offered the conversion but not the peer-only hook pause: a desktop
    // that attached without spawning, as after a reopen, on every platform.
    offered = true;
    peer = false;
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      register({ platform });
      await expect(
        routeWorkspaceSingleRepoConversion('golden-ws', window()),
      ).resolves.toBe(false);
    }
    expect(instruction).not.toHaveBeenCalled();
  });

  it('C3a fails closed on a latched or unreachable daemon on darwin, linux and win32 (CAN-9913 PR 7.11ac): unavailable, same_request, nothing sent or converted', async () => {
    const outage = {
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_request' },
      },
    };
    const reasonOf = (
      error: unknown,
    ): 'host_unavailable' | 'connection_lost' | null =>
      error instanceof Error && error.message === 'host'
        ? 'host_unavailable'
        : error instanceof Error && error.message === 'unreachable'
          ? 'connection_lost'
          : null;
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const onFallback = jest.fn();
      // Latched: no session is opened.
      register({ platform, reachable: (): boolean => false, onFallback });
      const latched = await routeWorkspaceSingleRepoConversion(
        'golden-ws',
        window(),
      ).catch((error: unknown) => error);
      expect(latched).toMatchObject({
        ...outage,
        payload: { ...outage.payload, details: { reason: 'latched' } },
      });
      expect(mayHaveBeenConverted(latched)).toBe(false);
      expect(session).not.toHaveBeenCalled();
      // Host setup failure, then a failed dial or a dropped session while
      // attaching: refused before any send.
      register({ platform, unreachableReason: reasonOf, onFallback });
      for (const [message, reason] of [
        ['host', 'host_unavailable'],
        ['unreachable', 'connection_lost'],
      ] as const) {
        session.mockRejectedValueOnce(new Error(message));
        const refused = await routeWorkspaceSingleRepoConversion(
          'golden-ws',
          window(),
        ).catch((error: unknown) => error);
        expect(refused).toMatchObject({
          ...outage,
          payload: { ...outage.payload, details: { reason } },
        });
        expect(
          (refused as { payload: { details: object } }).payload.details,
        ).not.toHaveProperty('idempotencyKey');
        expect(mayHaveBeenConverted(refused)).toBe(false);
        expect(onFallback).toHaveBeenLastCalledWith(reason);
      }
      // No known outage: the session error propagates unchanged.
      const unknown = new Error('boom');
      session.mockRejectedValueOnce(unknown);
      await expect(
        routeWorkspaceSingleRepoConversion('golden-ws', window()),
      ).rejects.toBe(unknown);
      session.mockClear();
    }
    expect(instruction).not.toHaveBeenCalled();
  });

  it("C3b sends a Windows window's conversion on the proven peer's session", async () => {
    register({ platform: 'win32' });
    instruction.mockResolvedValue({
      workspaceId: 'golden-ws',
      kind: 'single_repo',
    });
    await expect(
      routeWorkspaceSingleRepoConversion('golden-ws', window()),
    ).resolves.toBe(true);
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(instruction.mock.calls[0]?.[0]).toBe(TYPE_CONVERT);
  });

  it('C4 never converts in process after the send: a lost answer is "may have been converted" with its key, and a typed refusal keeps its payload', async () => {
    instruction.mockRejectedValueOnce(new Error('socket closed'));
    const lost = await routeWorkspaceSingleRepoConversion(
      'golden-ws',
      window(),
    ).catch((error: unknown) => error);
    expect(mayHaveBeenConverted(lost)).toBe(true);
    const sentOptions = instruction.mock.calls[0]?.[2] as
      | { metadata: { idempotencyKey: string } }
      | undefined;
    const key = sentOptions?.metadata.idempotencyKey;
    expect(lost).toMatchObject({
      payload: { kind: 'unavailable', details: { idempotencyKey: key } },
    });
    instruction.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'failed_precondition',
        message: 'Remove all worktrees before converting this project',
        details: { reason: 'has-worktrees' },
        retry: { kind: 'after_refresh', resource: 'core.workspace.get' },
      }),
    );
    const refused = await routeWorkspaceSingleRepoConversion(
      'golden-ws',
      window(),
    ).catch((error: unknown) => error);
    expect(mayHaveBeenConverted(refused)).toBe(false);
    expect(refused).toMatchObject({
      payload: {
        kind: 'failed_precondition',
        message: 'Remove all worktrees before converting this project',
      },
    });
  });

  it('C5 keeps every caller but the local window, and a read-only workspace, in process', async () => {
    const sender = new FakeSender(7);
    const local = localCaller(sender);
    for (const caller of [
      undefined,
      bridgeCaller(sender, 'controller'),
      { ...local, principalId: 'remote-device:controller' },
      { ...local, principalId: 'local-desktop-renderer:main' },
    ])
      await expect(
        routeWorkspaceSingleRepoConversion('golden-ws', caller),
      ).resolves.toBe(false);
    await expect(
      routeWorkspaceSingleRepoConversion('shared-container-viewer', local),
    ).resolves.toBe(false);
    expect(session).not.toHaveBeenCalled();
  });

  it("C6 the window's IPC sends only the conversion to single-repo, and main registers the route with its metadata saves", () => {
    const ipc = readFileSync(
      join(__dirname, '../../ipc/workspaces.ts'),
      'utf8',
    );
    // workspace:convert-type, registered as IPC_CHANNELS.workspaceConvertType.
    expect(ipc).toContain('IPC_CHANNELS.workspaceConvertType');
    expect(ipc).toContain(
      "targetType === 'single-repo' &&\n            (await convertToSingleRepoOnDaemon(request.workspaceId, caller))",
    );
    const runtime = readFileSync(
      join(__dirname, '../desktop-runtime.ts'),
      'utf8',
    );
    expect(runtime).toContain(
      'registerDesktopDaemonWorkspaceTypeConvertRoute(trackRoutedMetadataSave)',
    );
    expect(runtime).toContain('unregisterTypeConvertRoute();');
  });
});

describe("a new chat's repository rules on the daemon route (CAN-9912)", () => {
  /*
   * The daemon owns workspace_repo_rules, so main composes a new chat's
   * rules block through core.workspace.repoRules.compose, sending only the
   * chat's identifiers. Nothing reads the policy or a checkout in process:
   * without the daemon the chat starts without the block.
   */
  const COMPOSE = 'core.workspace.repoRules.compose';
  const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>();
  const session = jest.fn<Promise<DaemonWorkspaceRepoRulesClient>, []>();
  let offered = true;
  let unregister: () => void = () => undefined;

  function register(
    overrides: Partial<
      Parameters<typeof createDaemonWorkspaceRepoRulesRoute>[0]
    > = {},
  ): void {
    unregister();
    unregister = registerDaemonWorkspaceRepoRulesRoute(
      createDaemonWorkspaceRepoRulesRoute({
        platform: 'linux',
        session,
        unreachableReason: (error) =>
          error instanceof Error && error.message === 'unreachable'
            ? 'connection_lost'
            : null,
        ...overrides,
      }),
    );
  }

  beforeEach(() => {
    offered = true;
    query.mockReset();
    session.mockReset().mockImplementation(() =>
      Promise.resolve({
        query,
        signal: new AbortController().signal,
        manifest: {
          has: (kind: string, name: string): boolean =>
            offered && kind === 'operations' && name === COMPOSE,
        },
      } as unknown as DaemonWorkspaceRepoRulesClient),
    );
    register();
  });
  afterEach(() => unregister());

  it('R1 selects macOS, Linux and Windows', () => {
    expect(DAEMON_WORKSPACE_REPO_RULES_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it("R2 sends the chat's identifiers once, the workspace root as no member, and answers the daemon's block", async () => {
    query.mockResolvedValue({ block: '# Imported repository instructions' });
    await expect(
      composeWorktreeRepoRules('golden-ws', 'golden-wt', 'repo-a'),
    ).resolves.toBe('# Imported repository instructions');
    await expect(
      composeWorktreeRepoRules('golden-ws', 'golden-wt', '__workspace_root__'),
    ).resolves.toBe('# Imported repository instructions');
    await expect(
      composeWorktreeRepoRules('golden-ws', 'golden-wt', undefined),
    ).resolves.toBe('# Imported repository instructions');
    expect(query.mock.calls.map(([name, params]) => [name, params])).toEqual([
      [
        COMPOSE,
        {
          workspaceId: 'golden-ws',
          worktreeId: 'golden-wt',
          selectedRepoId: 'repo-a',
        },
      ],
      [COMPOSE, { workspaceId: 'golden-ws', worktreeId: 'golden-wt' }],
      [COMPOSE, { workspaceId: 'golden-ws', worktreeId: 'golden-wt' }],
    ]);
  });

  it('R3 never composes in process: an unknown platform, a latched or unreachable daemon, or one that does not offer compose rejects unavailable without sending', async () => {
    for (const overrides of [
      { platform: null },
      { reachable: (): boolean => false },
    ]) {
      register(overrides);
      await expect(
        composeWorktreeRepoRules('golden-ws', 'golden-wt', undefined),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    }
    register();
    session.mockRejectedValueOnce(new Error('unreachable'));
    await expect(
      composeWorktreeRepoRules('golden-ws', 'golden-wt', undefined),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    offered = false;
    await expect(
      composeWorktreeRepoRules('golden-ws', 'golden-wt', undefined),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    unregister();
    await expect(
      composeWorktreeRepoRules('golden-ws', 'golden-wt', undefined),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(query).not.toHaveBeenCalled();
  });

  it("R4 keeps a typed refusal's payload, and a lost answer is unavailable", async () => {
    const refusal = {
      kind: 'failed_precondition',
      code: 'core.workspace.repoRules.checkoutUnavailable',
      message: 'The checkout is unavailable.',
      retry: { kind: 'never' },
    } as const;
    query.mockRejectedValueOnce(new CanopyClientError(refusal));
    await expect(
      composeWorktreeRepoRules('golden-ws', 'golden-wt', undefined),
    ).rejects.toMatchObject({ payload: refusal });
    query.mockRejectedValueOnce(new Error('socket closed'));
    await expect(
      composeWorktreeRepoRules('golden-ws', 'golden-wt', undefined),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
  });

  const workspace = { workspaceId: 'golden-ws' };
  const checkout = { ...workspace, worktreeId: 'golden-wt' };
  const scanId = '12840372-1549-4332-b7b9-d0c224c395ae';
  const preview = { ...workspace, scanId, ruleId: 'rule' };
  const apply = { ...workspace, enabled: true, scanId };
  const local: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'golden-window',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.workspace.read', 'core.workspace.write'],
  };

  it('R5 keeps every repo-rules relay operation local-only, even with workspace grants', async () => {
    const { createDesktopRuntime } = await import('../desktop-runtime');
    const runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
    register();
    try {
      const refusal = {
        payload: {
          kind: 'permission_denied',
          code: 'core.workspace.repoRules.localOnly',
          message: 'Editor setup is available on the local desktop.',
          retry: { kind: 'never' },
        },
      };
      for (const principalId of [
        'remote-device:golden',
        'local-desktop-renderer:main',
        'portal:golden',
      ]) {
        const caller = { ...local, principalId };
        for (const [name, params] of [
          ['core.workspace.repoRules.scan', checkout],
          ['core.workspace.repoRules.preview', preview],
          ['core.workspace.repoRules.check', workspace],
          ['core.workspace.repoRules.status', workspace],
          ['core.workspace.repoRules.presence', checkout],
          [COMPOSE, checkout],
        ] as const) {
          expect(INTERFACE_RELAY_ALLOWLIST.authority.query).toContain(name);
          await expect(
            runtime.query(name, params, { caller }),
          ).rejects.toMatchObject(refusal);
        }
        expect(INTERFACE_RELAY_ALLOWLIST.authority.instruction).toContain(
          'core.workspace.repoRules.apply',
        );
        await expect(
          runtime.instruction('core.workspace.repoRules.apply', apply, {
            caller,
          }),
        ).rejects.toMatchObject(refusal);
      }
      expect(session).not.toHaveBeenCalled();
      const readOnly = INTERFACE_RELAY_ALLOWLIST['read-only'];
      for (const kind of ['query', 'instruction', 'stream'] as const)
        expect(
          readOnly[kind].filter((name) =>
            name.startsWith('core.workspace.repoRules.'),
          ),
        ).toEqual([]);
      query.mockResolvedValue({ block: '' });
      await expect(
        runtime.query(COMPOSE, checkout, { caller: local }),
      ).resolves.toEqual({ block: '' });
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.shutdown();
    }
  });

  function windowIpc(): {
    authorize: jest.Mock<Promise<unknown>, [string]>;
    setCaller(next: CanopyCallerDescriptor): void;
    invoke(channel: string, input: unknown): Promise<unknown>;
  } {
    const handlers = new Map<
      string,
      (event: unknown, input: unknown) => Promise<unknown>
    >();
    jest.mocked(registerIpcHandler).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as never);
    });
    let caller = local;
    const authorize = jest.fn<Promise<unknown>, [string]>((name) => {
      if (name === 'core.workspace.get')
        return Promise.resolve({ kind: 'git' });
      if (name === 'core.worktree.get') return Promise.resolve(workspace);
      throw new Error('Unexpected in-process query: ' + name);
    });
    registerRepoRulesHandlers({ query: authorize } as never, () => caller);
    return {
      authorize,
      setCaller(next: CanopyCallerDescriptor): void {
        caller = next;
      },
      invoke(channel: string, input: unknown): Promise<unknown> {
        const handler = handlers.get(channel);
        if (!handler) throw new Error('Missing channel ' + channel);
        return handler({}, input);
      },
    };
  }

  it('R7 sends all six authorized window operations directly, keeping the review bound to the scanning window', async () => {
    const ipc = windowIpc();
    const instruction = jest.fn().mockResolvedValue({ enabled: true });
    session.mockResolvedValue({
      query,
      instruction,
      signal: new AbortController().signal,
      manifest: { has: () => true },
    } as unknown as DaemonWorkspaceRepoRulesClient);
    register({ platform: 'win32' });
    query
      .mockResolvedValueOnce({ scanId })
      .mockResolvedValueOnce({ body: 'rule' })
      .mockResolvedValueOnce({ enabled: false })
      .mockResolvedValueOnce({ blocked: [] })
      .mockResolvedValueOnce({ cursorRulesPresent: true });
    await expect(
      ipc.invoke(IPC_CHANNELS.repoRulesScan, checkout),
    ).resolves.toEqual({ scanId });
    ipc.setCaller({ ...local, clientInstanceId: 'other-window' });
    for (const [channel, request] of [
      [IPC_CHANNELS.repoRulesPreview, preview],
      [IPC_CHANNELS.repoRulesApply, apply],
    ] as const)
      await expect(ipc.invoke(channel, request)).rejects.toThrow(
        'This review is unavailable or expired. Scan again.',
      );
    ipc.setCaller(local);
    await expect(
      ipc.invoke(IPC_CHANNELS.repoRulesPreview, preview),
    ).resolves.toEqual({ body: 'rule' });
    await expect(
      ipc.invoke(IPC_CHANNELS.repoRulesStatus, workspace),
    ).resolves.toEqual({ enabled: false });
    await expect(
      ipc.invoke(IPC_CHANNELS.repoRulesCheck, workspace),
    ).resolves.toEqual({ blocked: [] });
    await expect(
      ipc.invoke(IPC_CHANNELS.editorSetupPresence, checkout),
    ).resolves.toEqual({ cursorRulesPresent: true });
    await expect(
      ipc.invoke(IPC_CHANNELS.repoRulesApply, apply),
    ).resolves.toEqual({ enabled: true });
    expect(query.mock.calls.map(([name, params]) => [name, params])).toEqual([
      ['core.workspace.repoRules.scan', checkout],
      ['core.workspace.repoRules.preview', preview],
      ['core.workspace.repoRules.status', workspace],
      ['core.workspace.repoRules.check', workspace],
      ['core.workspace.repoRules.presence', checkout],
    ]);
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(instruction).toHaveBeenCalledWith(
      'core.workspace.repoRules.apply',
      apply,
      expect.anything(),
    );
    expect(
      ipc.authorize.mock.calls.filter(([name]) => name === 'core.worktree.get'),
    ).toHaveLength(2);
  });

  it('R8 denies remote IPC before authorization and answers absent only for a failed presence read', async () => {
    const ipc = windowIpc();
    ipc.setCaller({ ...local, principalId: 'remote-device:golden' });
    await expect(
      ipc.invoke(IPC_CHANNELS.editorSetupPresence, checkout),
    ).rejects.toThrow('Editor setup is available on the local desktop.');
    expect(ipc.authorize).not.toHaveBeenCalled();
    ipc.setCaller(local);
    // The test session advertises compose alone.
    await expect(
      daemonWorkspaceRepoRulesRoute().presence(checkout),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(query).not.toHaveBeenCalled();
    session.mockClear();
    register({ reachable: () => false });
    await expect(
      daemonWorkspaceRepoRulesRoute().presence(checkout),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    for (const state of ['latched', 'unregistered']) {
      if (state === 'unregistered') unregister();
      await expect(
        ipc.invoke(IPC_CHANNELS.editorSetupPresence, checkout),
      ).resolves.toEqual({ cursorRulesPresent: false });
      await expect(
        ipc.invoke(IPC_CHANNELS.repoRulesStatus, workspace),
      ).rejects.toThrow('Editor setup is unavailable right now. Try again.');
      await expect(
        ipc.invoke(IPC_CHANNELS.repoRulesApply, {
          ...workspace,
          enabled: false,
        }),
      ).rejects.toThrow('Editor setup is unavailable right now. Try again.');
    }
    expect(session).not.toHaveBeenCalled();
    const source = readFileSync(
      join(__dirname, '../../ipc/repo-rules.ts'),
      'utf8',
    );
    expect(source).not.toContain('repo-rules/worker');
    expect(source).not.toContain('resolveRepoRuleCheckouts');
  });

  describe('an unavailable daemon is retryable, a lost apply is not (CAN-9912 L6)', () => {
    const retryable = {
      payload: {
        kind: 'unavailable',
        message: 'Editor setup is unavailable right now. Try again.',
        retry: { kind: 'same_request' },
      },
    };

    it('R9 answers every unsent failure, and a lost read, as unavailable to retry with the same request', async () => {
      for (const overrides of [
        { platform: null },
        { reachable: (): boolean => false },
      ]) {
        register(overrides);
        await expect(
          daemonWorkspaceRepoRulesRoute().status(workspace),
        ).rejects.toMatchObject(retryable);
      }
      register();
      session.mockRejectedValueOnce(new Error('unreachable'));
      await expect(
        daemonWorkspaceRepoRulesRoute().compose(checkout),
      ).rejects.toMatchObject(retryable);
      // The test session advertises compose alone.
      await expect(
        daemonWorkspaceRepoRulesRoute().check(workspace),
      ).rejects.toMatchObject(retryable);
      query.mockRejectedValueOnce(new Error('socket closed'));
      await expect(
        daemonWorkspaceRepoRulesRoute().compose(checkout),
      ).rejects.toMatchObject(retryable);
      // The client's own errors when the connection drops after the send.
      for (const lost of [
        { kind: 'cancelled', message: 'The operation was cancelled.' },
        { kind: 'unavailable', message: 'Connection closed.' },
        { kind: 'deadline_exceeded', message: 'The request deadline passed.' },
        { kind: 'not_found', message: 'The client lease expired.' },
      ] as const) {
        query.mockRejectedValueOnce(
          new CanopyClientError({ ...lost, retry: { kind: 'never' } }),
        );
        await expect(
          daemonWorkspaceRepoRulesRoute().compose(checkout),
        ).rejects.toMatchObject(retryable);
      }
      // An overloaded daemon's own retry, with its delay, is kept.
      const overloaded = {
        kind: 'resource_exhausted',
        message: 'Too many requests in flight on this connection.',
        retry: { kind: 'same_request', delayMs: 100 },
      } as const;
      query.mockRejectedValueOnce(new CanopyClientError(overloaded));
      await expect(
        daemonWorkspaceRepoRulesRoute().compose(checkout),
      ).rejects.toMatchObject({ payload: overloaded });
      unregister();
      await expect(
        daemonWorkspaceRepoRulesRoute().status(workspace),
      ).rejects.toMatchObject(retryable);
      // No registration answers before the review check.
      await expect(
        daemonWorkspaceRepoRulesRoute().preview(preview, 'golden-window'),
      ).rejects.toMatchObject(retryable);
    });

    it('R9 answers an unsent apply as unavailable that is never retried', async () => {
      // CoreWorkspaceRepoRulesApplyErrorSchema admits never and after_refresh only.
      const neverRetried = {
        payload: { ...retryable.payload, retry: { kind: 'never' } },
      };
      const instruction = jest.fn();
      const refusedUnsent = async (): Promise<void> => {
        const error: unknown = await daemonWorkspaceRepoRulesRoute()
          .apply({ ...workspace, enabled: false }, 'golden-window')
          .then(
            () => null,
            (rejection: unknown) => rejection,
          );
        expect(error).toMatchObject(neverRetried);
        expect(
          CoreWorkspaceRepoRulesApplyErrorSchema.safeParse(
            (error as CanopyOperationError).payload,
          ).success,
        ).toBe(true);
      };
      for (const overrides of [
        { platform: null },
        { reachable: (): boolean => false },
      ]) {
        register(overrides);
        await refusedUnsent();
      }
      register();
      session.mockRejectedValueOnce(new Error('unreachable'));
      await refusedUnsent();
      // A daemon that does not offer apply.
      session.mockResolvedValueOnce({
        query,
        instruction,
        signal: new AbortController().signal,
        manifest: { has: () => false },
      } as unknown as DaemonWorkspaceRepoRulesClient);
      await refusedUnsent();
      unregister();
      await refusedUnsent();
      // No registration answers before the review check.
      await expect(
        daemonWorkspaceRepoRulesRoute().apply(apply, 'golden-window'),
      ).rejects.toMatchObject(neverRetried);
      expect(instruction).not.toHaveBeenCalled();
    });

    it('R9 keeps an unsent apply unavailable and never retried through the desktop dispatcher', async () => {
      // The dispatcher checks every refusal against the operation's error
      // schema and rewrites one it does not admit into `internal`. Settings'
      // IPC skips that check, so the relay path is asserted here.
      const { createDesktopRuntime } = await import('../desktop-runtime');
      const runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
      const instruction = jest.fn();
      const unsentApply = {
        payload: {
          kind: 'unavailable',
          message: 'Editor setup is unavailable right now. Try again.',
          retry: { kind: 'never' },
        },
      };
      try {
        const applyOnDispatcher = (): Promise<unknown> =>
          runtime.instruction(
            'core.workspace.repoRules.apply',
            { ...workspace, enabled: false },
            { caller: local },
          );
        for (const overrides of [
          { platform: null },
          { reachable: (): boolean => false },
        ]) {
          register(overrides);
          await expect(applyOnDispatcher()).rejects.toMatchObject(unsentApply);
        }
        register();
        session.mockRejectedValueOnce(new Error('unreachable'));
        await expect(applyOnDispatcher()).rejects.toMatchObject(unsentApply);
        // A daemon that does not offer apply.
        session.mockResolvedValueOnce({
          query,
          instruction,
          signal: new AbortController().signal,
          manifest: { has: () => false },
        } as unknown as DaemonWorkspaceRepoRulesClient);
        await expect(applyOnDispatcher()).rejects.toMatchObject(unsentApply);
        unregister();
        await expect(applyOnDispatcher()).rejects.toMatchObject(unsentApply);
        // A read on the same dispatcher keeps its same-request retry.
        await expect(
          runtime.query('core.workspace.repoRules.status', workspace, {
            caller: local,
          }),
        ).rejects.toMatchObject(retryable);
        expect(instruction).not.toHaveBeenCalled();
      } finally {
        await runtime.shutdown();
      }
    });

    it('R10 never retries an apply whose answer was lost after the send', async () => {
      const instruction = jest
        .fn()
        .mockRejectedValue(new Error('socket closed'));
      session.mockResolvedValue({
        query,
        instruction,
        signal: new AbortController().signal,
        manifest: { has: () => true },
      } as unknown as DaemonWorkspaceRepoRulesClient);
      register();
      await expect(
        daemonWorkspaceRepoRulesRoute().apply(
          { ...workspace, enabled: false },
          'golden-window',
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.workspace.repoRules.outcomeUnknown',
          retry: { kind: 'never' },
        },
      });
      expect(instruction).toHaveBeenCalledTimes(1);
    });

    it("R10 answers the client's own error for a dropped connection as an apply outcome unknown, and keeps the daemon's refusals", async () => {
      const instruction = jest.fn();
      session.mockResolvedValue({
        query,
        instruction,
        signal: new AbortController().signal,
        manifest: { has: () => true },
      } as unknown as DaemonWorkspaceRepoRulesClient);
      register();
      const sendApply = (): Promise<unknown> =>
        daemonWorkspaceRepoRulesRoute().apply(
          { ...workspace, enabled: false },
          'golden-window',
        );
      for (const lost of [
        { kind: 'cancelled', message: 'The operation was cancelled.' },
        { kind: 'unavailable', message: 'Connection closed.' },
        { kind: 'deadline_exceeded', message: 'The request deadline passed.' },
        // An admitted call whose lease expired or moved may still have saved.
        { kind: 'not_found', message: 'The client lease expired.' },
        {
          kind: 'failed_precondition',
          message: 'The client lease moved to another connection.',
        },
      ] as const) {
        instruction.mockRejectedValueOnce(
          new CanopyClientError({ ...lost, retry: { kind: 'never' } }),
        );
        await expect(sendApply()).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.workspace.repoRules.outcomeUnknown',
            retry: { kind: 'never' },
          },
        });
      }
      for (const refusal of [
        {
          kind: 'conflict',
          code: 'core.workspace.repoRules.policyChanged',
          message: 'The policy changed.',
          retry: { kind: 'never' },
        },
        {
          kind: 'internal',
          code: 'core.workspace.repoRules.saveFailed',
          message: 'The policy could not be saved.',
          retry: { kind: 'never' },
        },
        {
          kind: 'permission_denied',
          message: 'Missing grant.',
          retry: { kind: 'never' },
        },
      ] as const) {
        instruction.mockRejectedValueOnce(new CanopyClientError(refusal));
        await expect(sendApply()).rejects.toMatchObject({ payload: refusal });
      }
      expect(instruction).toHaveBeenCalledTimes(8);
    });

    it('R11 answers an apply the daemon refused before admitting it as not applied, never as an unknown outcome', async () => {
      // The daemon's own refusal as a draining dispatcher answers it.
      const APPLY_OP = 'core.workspace.repoRules.apply';
      const handler = jest.fn();
      const daemon = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: {},
          instructions: {
            [APPLY_OP]: CANOPY_INSTRUCTION_DEFINITIONS[APPLY_OP],
          },
          streams: {},
        },
        handlers: {
          queries: {},
          instructions: { [APPLY_OP]: handler },
          streams: {},
        },
      });
      daemon.drainInstructions();
      const draining: unknown = await Promise.resolve()
        .then(() =>
          daemon.instruction(
            APPLY_OP,
            { ...workspace, enabled: false },
            { caller: local },
          ),
        )
        .then(
          () => null,
          (rejection: unknown) => rejection,
        );
      expect(handler).not.toHaveBeenCalled();
      expect(draining).toBeInstanceOf(CanopyOperationError);
      // The apply error schema declares the runtime's not-admitted code, so
      // the draining runtime's refusal carries it (repoRules.apply.md).
      expect((draining as CanopyOperationError).payload).toMatchObject({
        kind: 'unavailable',
        code: 'core.runtime.notAdmitted',
        retry: { kind: 'never' },
      });
      const referenceId = 'ERR-0123ABCD';
      const instruction = jest.fn();
      session.mockResolvedValue({
        query,
        instruction,
        signal: new AbortController().signal,
        manifest: { has: () => true },
      } as unknown as DaemonWorkspaceRepoRulesClient);
      register();
      const sendApply = (): Promise<unknown> =>
        daemonWorkspaceRepoRulesRoute()
          .apply({ ...workspace, enabled: false }, 'golden-window')
          .then(
            () => null,
            (rejection: unknown) => rejection,
          );
      const notApplied = {
        kind: 'unavailable',
        message: 'Editor setup is unavailable right now. Try again.',
        retry: { kind: 'never' },
      };
      // Kind and code decide, never the words (repoRules.apply.md "Errors").
      for (const refused of [
        { ...(draining as CanopyOperationError).payload, referenceId },
        {
          kind: 'not_found',
          code: 'core.runtime.notAdmitted',
          message: DAEMON_LEASE_REQUIRED_MESSAGE,
          referenceId,
          retry: { kind: 'never' },
        },
        {
          kind: 'unavailable',
          code: 'core.runtime.notAdmitted',
          message: 'Reworded by a later daemon.',
          retry: { kind: 'never' },
        },
      ] as const) {
        instruction.mockRejectedValueOnce(new CanopyClientError(refused));
        const error = await sendApply();
        expect(error).toBeInstanceOf(CanopyOperationError);
        const { payload } = error as CanopyOperationError;
        expect(payload).toEqual(notApplied);
        expect(
          CoreWorkspaceRepoRulesApplyErrorSchema.safeParse(payload).success,
        ).toBe(true);
      }
      // The same words, even referenced, without the code may have saved.
      for (const lost of [
        {
          kind: 'unavailable',
          message: 'The runtime is unavailable.',
          referenceId,
          retry: { kind: 'never' },
        },
        {
          kind: 'not_found',
          message: DAEMON_LEASE_REQUIRED_MESSAGE,
          referenceId,
          retry: { kind: 'never' },
        },
        {
          kind: 'unavailable',
          message: 'The outcome is unknown.',
          referenceId,
          retry: { kind: 'never' },
        },
        {
          kind: 'not_found',
          message: 'The client lease expired.',
          referenceId,
          retry: { kind: 'never' },
        },
      ] as const) {
        instruction.mockRejectedValueOnce(new CanopyClientError(lost));
        await expect(sendApply()).resolves.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.workspace.repoRules.outcomeUnknown',
            retry: { kind: 'never' },
          },
        });
      }
      expect(instruction).toHaveBeenCalledTimes(7);
      await daemon.shutdown();
    });
  });

  it('R6 main keeps no policy, path resolver or checkout reader of its own', () => {
    const read = (file: string): string =>
      readFileSync(join(__dirname, '../../repo-rules', file), 'utf8');
    // CAN-9912: editor-setup:presence went to the daemon with its reader.
    expect(existsSync(join(__dirname, '../../repo-rules/worker.ts'))).toBe(
      false,
    );
    expect(read('host.ts')).not.toContain('resolveRepoRuleCheckouts');
    for (const file of ['state.ts', 'host.ts']) {
      const source = read(file);
      expect(source).not.toContain('getWorkspaceRepoRulesStatePath');
      expect(source).not.toContain('repo-rules-store');
      expect(source).not.toContain('RepoRulesPolicy(');
      expect(source).not.toContain('REPO_RULES_SESSION_READER');
    }
  });
});

describe('worktree settings and retention fail closed on daemon outage (CAN-9913 PR 7.11ah)', () => {
  const sender = new FakeSender(11);
  const windowCaller = localCaller(sender);
  const updateRequest = {
    workspaceId: 'golden-ws',
    worktreeId: 'golden-wt',
    patch: { pinned: true },
  };
  const moveRequest = {
    workspaceId: 'golden-ws',
    activeWorktreeId: 'golden-wt-a',
    overWorktreeId: 'golden-wt-b',
  };
  const retentionRequest = {
    workspaceId: 'golden-ws',
    patch: { archiveRetentionDays: 14 },
  };
  const refused = (reason: string, message: string): Error =>
    new Error(`${reason}:${message}`);

  it.each(['darwin', 'linux', 'win32'] as const)(
    'refuses all three local-window writes with unavailable (latched) on %s without opening a session or reading revisions',
    async (platform) => {
      const session = jest.fn<Promise<DaemonWorktreeSettingsClient>, []>();
      const onFallback = jest.fn();
      const readWorktreeRevision = jest.fn(() =>
        Promise.resolve({ status: 'eligible', revision: 3 } as never),
      );
      const afterSave = jest.fn(() => Promise.resolve());
      const unregister = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform,
          reachable: () => false,
          session,
          unreachableReason: () => 'host_unavailable',
          onFallback,
          readWorktreeRevision,
          afterSave,
        }),
      );
      try {
        for (const run of [
          (): Promise<unknown> =>
            routeWorktreeUpdate(updateRequest, windowCaller),
          (): Promise<unknown> => routeWorktreeMove(moveRequest, windowCaller),
          (): Promise<unknown> =>
            routeWorkspaceRetentionUpdate(
              retentionRequest,
              windowCaller,
              refused,
            ),
        ]) {
          const error = await run().catch((caught: unknown) => caught);
          expect(error).toBeInstanceOf(CanopyOperationError);
          expect(error).toMatchObject({
            payload: {
              kind: 'unavailable',
              code: WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
              message: 'The background service is unavailable. Try again.',
              details: { reason: 'latched', effects: 'none' },
              retry: { kind: 'same_request' },
            },
          });
        }
        expect(session).not.toHaveBeenCalled();
        expect(onFallback).not.toHaveBeenCalled();
        expect(readWorktreeRevision).not.toHaveBeenCalled();
        expect(afterSave).not.toHaveBeenCalled();
      } finally {
        unregister();
      }
    },
  );

  it.each([
    ['darwin', 'host_unavailable'],
    ['darwin', 'connection_lost'],
    ['linux', 'host_unavailable'],
    ['linux', 'connection_lost'],
    ['win32', 'host_unavailable'],
    ['win32', 'connection_lost'],
  ] as const)(
    'records fallback and refuses all three local-window writes on %s when session acquisition fails with %s',
    async (platform, reason) => {
      const session = jest.fn<Promise<DaemonWorktreeSettingsClient>, []>(() =>
        Promise.reject(new Error(`daemon ${reason}`)),
      );
      const onFallback = jest.fn();
      const readWorktreeRevision = jest.fn(() =>
        Promise.resolve({ status: 'eligible', revision: 3 } as never),
      );
      const afterSave = jest.fn(() => Promise.resolve());
      const unregister = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform,
          reachable: () => true,
          session,
          unreachableReason: () => reason,
          onFallback,
          readWorktreeRevision,
          afterSave,
        }),
      );
      try {
        for (const run of [
          (): Promise<unknown> =>
            routeWorktreeUpdate(updateRequest, windowCaller),
          (): Promise<unknown> => routeWorktreeMove(moveRequest, windowCaller),
          (): Promise<unknown> =>
            routeWorkspaceRetentionUpdate(
              retentionRequest,
              windowCaller,
              refused,
            ),
        ]) {
          const error = await run().catch((caught: unknown) => caught);
          expect(error).toBeInstanceOf(CanopyOperationError);
          expect(error).toMatchObject({
            payload: {
              kind: 'unavailable',
              code: WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
              message: 'The background service is unavailable. Try again.',
              details: { reason, effects: 'none' },
              retry: { kind: 'same_request' },
            },
          });
        }
        expect(session).toHaveBeenCalledTimes(3);
        expect(onFallback.mock.calls).toEqual([[reason], [reason], [reason]]);
        expect(readWorktreeRevision).not.toHaveBeenCalled();
        expect(afterSave).not.toHaveBeenCalled();
      } finally {
        unregister();
      }
    },
  );

  it('keeps unselected hosts, Remote Control and non-window callers, keyed retries and reserved workspaces in process for worktree saves even during an outage, and refuses each retention save unsent (CAN-4414)', async () => {
    const session = jest.fn<Promise<DaemonWorktreeSettingsClient>, []>();
    const onFallback = jest.fn();
    const afterSave = jest.fn(() => Promise.resolve());

    const unregisterUnselected = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: null,
        reachable: () => false,
        session,
        unreachableReason: () => 'host_unavailable',
        onFallback,
        readWorktreeRevision: () => Promise.resolve(null),
        afterSave,
      }),
    );
    try {
      await expect(
        routeWorktreeUpdate(updateRequest, windowCaller),
      ).resolves.toBe(false);
      await expect(routeWorktreeMove(moveRequest, windowCaller)).resolves.toBe(
        false,
      );
      // CAN-4414: retention is daemon-only, so an unselected host refuses it.
      await expect(
        routeWorkspaceRetentionUpdate(retentionRequest, windowCaller, refused),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: { operation: 'core.workspace.retention.update' },
          retry: { kind: 'never' },
        },
      });
    } finally {
      unregisterUnselected();
    }

    const unregisterSelected = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'darwin',
        reachable: () => false,
        session,
        unreachableReason: () => 'host_unavailable',
        onFallback,
        readWorktreeRevision: () => Promise.resolve(null),
        afterSave,
      }),
    );
    try {
      for (const caller of [
        undefined,
        bridgeCaller(sender, 'controller'),
        { ...windowCaller, principalId: 'remote-device:controller' },
        { ...windowCaller, clientInstanceId: 'electron-main:advisor' },
      ]) {
        await expect(routeWorktreeUpdate(updateRequest, caller)).resolves.toBe(
          false,
        );
        await expect(routeWorktreeMove(moveRequest, caller)).resolves.toBe(
          false,
        );
      }
      // CAN-4414: a caller main doesn't send for is refused unsent; a
      // Remote Control bridge is sent, so the latched daemon refuses it.
      for (const caller of [
        undefined,
        { ...windowCaller, principalId: 'remote-device:controller' },
        { ...windowCaller, clientInstanceId: 'electron-main:advisor' },
      ]) {
        await expect(
          routeWorkspaceRetentionUpdate(retentionRequest, caller, refused),
        ).rejects.toMatchObject({
          payload: { kind: 'permission_denied', retry: { kind: 'never' } },
        });
      }
      await expect(
        routeWorkspaceRetentionUpdate(
          retentionRequest,
          bridgeCaller(sender, 'controller'),
          refused,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
          details: { reason: 'latched', effects: 'none' },
          retry: { kind: 'same_request' },
        },
      });
      await expect(
        routeWorktreeUpdate(
          { ...updateRequest, idempotencyKey: 'caller-key' },
          windowCaller,
        ),
      ).resolves.toBe(false);
      await expect(
        routeWorktreeMove(
          { ...moveRequest, idempotencyKey: 'caller-key' },
          windowCaller,
        ),
      ).resolves.toBe(false);
      // A keyed retention save is sent with its key scoped to the caller's
      // principal, so the latched refusal names that key for a retry.
      await expect(
        routeWorkspaceRetentionUpdate(
          { ...retentionRequest, idempotencyKey: 'caller-key' },
          windowCaller,
          refused,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: {
            idempotencyKey: forwardedIdempotencyKey(windowCaller, 'caller-key'),
            reason: 'latched',
          },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      await expect(
        routeWorktreeUpdate(
          { ...updateRequest, workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID },
          windowCaller,
        ),
      ).resolves.toBe(false);
      // Read-only and fence-reserved scopes are refused before any send.
      await expect(
        routeWorkspaceRetentionUpdate(
          {
            ...retentionRequest,
            workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
          },
          windowCaller,
          refused,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          details: { reason: 'read-only-scope' },
        },
      });
      await expect(
        routeWorkspaceRetentionUpdate(
          { ...retentionRequest, workspaceId: 'plan-explore-chat' },
          windowCaller,
          refused,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          details: { reason: 'invalid-request' },
        },
      });
      expect(session).not.toHaveBeenCalled();
      expect(onFallback).not.toHaveBeenCalled();
      expect(afterSave).not.toHaveBeenCalled();
    } finally {
      unregisterSelected();
    }
  });

  it('keeps unadvertised worktree ops and null prepare in process, refuses unadvertised and attached non-peer retention unsent, and rethrows a non-unreachable session error unchanged', async () => {
    const instruction = jest.fn(() => Promise.resolve({}));
    const afterSave = jest.fn(() => Promise.resolve());
    let offered = new Set<string>();
    const unregisterOffered = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'win32',
        reachable: () => true,
        session: () =>
          Promise.resolve({
            instruction,
            signal: new AbortController().signal,
            manifest: {
              has: (kind: string, name: string): boolean =>
                kind === 'operations' && offered.has(name),
            },
          } as unknown as DaemonWorktreeSettingsClient),
        unreachableReason: () => null,
        readWorktreeRevision: () => Promise.resolve(null),
        afterSave,
      }),
    );
    try {
      await expect(
        routeWorktreeUpdate(updateRequest, windowCaller),
      ).resolves.toBe(false);
      await expect(routeWorktreeMove(moveRequest, windowCaller)).resolves.toBe(
        false,
      );
      const unserved = {
        payload: {
          kind: 'capability_unavailable',
          details: { operation: 'core.workspace.retention.update' },
          retry: { kind: 'never' },
        },
      };
      await expect(
        routeWorkspaceRetentionUpdate(retentionRequest, windowCaller, refused),
      ).rejects.toMatchObject(unserved);

      // Attached non-peer advertises retention without peer-only core.worktree.update.
      offered = new Set(['core.workspace.retention.update']);
      await expect(
        routeWorkspaceRetentionUpdate(retentionRequest, windowCaller, refused),
      ).rejects.toMatchObject(unserved);

      // Null revision returns null from prepare -> keeps in process.
      offered = new Set(['core.worktree.update']);
      await expect(
        routeWorktreeUpdate(updateRequest, windowCaller),
      ).resolves.toBe(false);
      expect(instruction).not.toHaveBeenCalled();
      expect(afterSave).not.toHaveBeenCalled();
    } finally {
      unregisterOffered();
    }

    const unexpected = new Error('unexpected session failure');
    const onFallback = jest.fn();
    const unregisterUnexpected = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'linux',
        reachable: () => true,
        session: () => Promise.reject(unexpected),
        unreachableReason: () => null,
        onFallback,
        readWorktreeRevision: () => Promise.resolve(null),
        afterSave,
      }),
    );
    try {
      await expect(
        routeWorktreeUpdate(updateRequest, windowCaller),
      ).rejects.toBe(unexpected);
      await expect(routeWorktreeMove(moveRequest, windowCaller)).rejects.toBe(
        unexpected,
      );
      await expect(
        routeWorkspaceRetentionUpdate(retentionRequest, windowCaller, refused),
      ).rejects.toBe(unexpected);
      expect(onFallback).not.toHaveBeenCalled();
      expect(afterSave).not.toHaveBeenCalled();
    } finally {
      unregisterUnexpected();
    }
  });

  describe('retention decided only by the daemon (CAN-4414)', () => {
    const relayCaller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-renderer:main',
      clientInstanceId: 'electron-main:renderer-relay',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.workspace.write'],
    };
    const typedRefusal = (reason: RetentionRefusal, message: string): Error =>
      new WorkspaceRetentionRefusedError(reason, message);

    interface Sent {
      readonly operation: string;
      readonly params: unknown;
      readonly idempotencyKey: string;
    }

    function daemon(
      options: {
        readonly platform?: 'darwin' | 'linux' | 'win32';
        readonly answer?: () => Promise<unknown>;
        readonly offered?: readonly string[];
      } = {},
    ): {
      readonly sent: Sent[];
      readonly saves: unknown[];
      readonly session: jest.Mock;
      readonly unregister: () => void;
    } {
      const sent: Sent[] = [];
      const saves: unknown[] = [];
      const offered = new Set(
        options.offered ?? [
          'core.workspace.retention.update',
          'core.worktree.update',
        ],
      );
      const session = jest.fn(() =>
        Promise.resolve({
          signal: new AbortController().signal,
          manifest: {
            has: (kind: string, name: string): boolean =>
              kind === 'operations' && offered.has(name),
          },
          instruction: (
            operation: string,
            params: unknown,
            call: { metadata: { idempotencyKey: string } },
          ): Promise<unknown> => {
            sent.push({
              operation,
              params,
              idempotencyKey: call.metadata.idempotencyKey,
            });
            return options.answer
              ? options.answer()
              : Promise.resolve({
                  workspaceId: 'golden-ws',
                  activityBaselineRecorded: true,
                });
          },
        } as unknown as DaemonWorktreeSettingsClient),
      );
      const unregister = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: options.platform ?? 'darwin',
          reachable: () => true,
          session,
          unreachableReason: () => null,
          readWorktreeRevision: () => Promise.resolve(null),
          afterSave: (save) => {
            saves.push(save);
          },
        }),
      );
      return { sent, saves, session, unregister };
    }

    /** The IPC projection; main's own dispatcher must never be reached. */
    const ipc = (
      caller: CanopyCallerDescriptor,
    ): ReturnType<typeof projectedWorkspaceGuardedCommands> =>
      projectedWorkspaceGuardedCommands({
        dispatcher: {
          instruction: () => {
            throw new Error('Decided in process.');
          },
        } as never,
        caller,
      });

    /** A wire call main's kernel admitted, through the registered handler. */
    const wire = async (
      caller: CanopyCallerDescriptor,
      idempotencyKey: string,
      patch: { archiveRetentionDays: number | null } = {
        archiveRetentionDays: 14,
      },
      expectedRevision?: number,
    ): Promise<unknown> =>
      createCoreWorkspaceGuardedAdapter().instructions[
        'core.workspace.retention.update'
      ](
        {
          workspaceId: 'golden-ws',
          ...(expectedRevision !== undefined && { expectedRevision }),
          patch,
          _meta: { idempotencyKey },
        },
        {
          caller,
          metadata: { idempotencyKey },
          signal: new AbortController().signal,
        } as never,
      );

    it.each(['darwin', 'linux', 'win32'] as const)(
      'sends window, bridge, keyed and wire saves on main session on %s and answers with the daemon decision, Auto Delete baseline included',
      async (platform) => {
        const { sent, saves, unregister } = daemon({ platform });
        try {
          const bridge = bridgeCaller(sender, 'controller');
          for (const caller of [windowCaller, bridge])
            await expect(
              ipc(caller).updateRetention({
                workspaceId: 'golden-ws',
                patch: { archiveRetentionDays: 14, autoArchiveDays: 30 },
                source: 'workspace_settings',
              }),
            ).resolves.toEqual({
              workspaceId: 'golden-ws',
              activityBaselineRecorded: true,
            });
          await expect(
            ipc(windowCaller).updateRetention({
              workspaceId: 'golden-ws',
              patch: { archiveRetentionDays: 14 },
              source: 'workspace_settings',
              idempotencyKey: 'caller-key',
            }),
          ).resolves.toMatchObject({ activityBaselineRecorded: true });
          await expect(wire(relayCaller, 'relay-key')).resolves.toEqual({
            workspaceId: 'golden-ws',
            activityBaselineRecorded: true,
          });
          expect(
            sent.map(({ operation, params }) => [operation, params]),
          ).toEqual([
            [
              'core.workspace.retention.update',
              expect.objectContaining({
                workspaceId: 'golden-ws',
                patch: { archiveRetentionDays: 14, autoArchiveDays: 30 },
              }),
            ],
            [
              'core.workspace.retention.update',
              expect.objectContaining({
                patch: { archiveRetentionDays: 14, autoArchiveDays: 30 },
              }),
            ],
            [
              'core.workspace.retention.update',
              expect.objectContaining({ patch: { archiveRetentionDays: 14 } }),
            ],
            [
              'core.workspace.retention.update',
              expect.objectContaining({ patch: { archiveRetentionDays: 14 } }),
            ],
          ]);
          const [windowKey, bridgeKey, keyed, relayed] = sent.map(
            ({ idempotencyKey }) => idempotencyKey,
          );
          // An unkeyed IPC save mints a fresh key; a keyed one, as a wire
          // call's, is scoped to its caller's principal.
          expect(windowKey).not.toBe(bridgeKey);
          expect(keyed).toBe(
            forwardedIdempotencyKey(windowCaller, 'caller-key'),
          );
          expect(relayed).toBe(
            forwardedIdempotencyKey(relayCaller, 'relay-key'),
          );
          expect(relayed).not.toBe(
            forwardedIdempotencyKey({ principalId: 'agent:1' }, 'relay-key'),
          );
          expect(saves).toHaveLength(4);
          expect(saves[0]).toEqual({
            operation: 'core.workspace.retention.update',
            workspaceId: 'golden-ws',
          });
        } finally {
          unregister();
        }
      },
    );

    it('answers with the daemon baseline decision whichever way it went', async () => {
      const { unregister } = daemon({
        answer: () =>
          Promise.resolve({
            workspaceId: 'golden-ws',
            activityBaselineRecorded: false,
          }),
      });
      try {
        await expect(
          routeWorkspaceRetentionUpdate(
            {
              ...retentionRequest,
              patch: { archiveRetentionDays: 14, autoArchiveDays: 7 },
            },
            windowCaller,
            typedRefusal,
          ),
        ).resolves.toEqual({
          workspaceId: 'golden-ws',
          activityBaselineRecorded: false,
        });
      } finally {
        unregister();
      }
    });

    it('refuses a lost or malformed answer as may have been saved, keyed for a forwarded caller', async () => {
      for (const answer of [
        (): Promise<unknown> => Promise.reject(new Error('socket closed')),
        (): Promise<unknown> =>
          Promise.reject(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'The runtime is unavailable.',
              retry: { kind: 'never' },
            }),
          ),
        (): Promise<unknown> => Promise.resolve({ workspaceId: 'golden-ws' }),
      ]) {
        const { sent, saves, unregister } = daemon({ answer });
        try {
          const lost = await ipc(windowCaller)
            .updateRetention({
              workspaceId: 'golden-ws',
              patch: { archiveRetentionDays: 14 },
              source: 'workspace_settings',
            })
            .catch((error: unknown) => error);
          expect(lost).toBeInstanceOf(CanopyOperationError);
          expect(lost).toMatchObject({
            payload: {
              kind: 'unavailable',
              message:
                'This change may have been saved. Check the project before trying again.',
              details: { idempotencyKey: sent[0]?.idempotencyKey },
              retry: { kind: 'after_refresh', resource: 'workspaces' },
            },
          });
          const forwarded = forwardedIdempotencyKey(relayCaller, 'relay-key');
          const keyed = await wire(relayCaller, 'relay-key').catch(
            (error: unknown) => error,
          );
          expect(keyed).toMatchObject({
            payload: {
              kind: 'unavailable',
              details: { idempotencyKey: forwarded },
              retry: { kind: 'same_idempotency_key' },
            },
          });
          // A same-key resend can't apply it twice: the outage, not refresh-first.
          expect(readErrorClassification(keyed)?.code).toBe(
            'external.background_service_unavailable',
          );
          // Sent once each; nothing was resent or decided in process.
          expect(sent).toHaveLength(2);
          expect(saves).toHaveLength(2);
        } finally {
          unregister();
        }
      }
    });

    /** A window's save through the registered `workspace:set-archive-retention` handler. */
    async function retentionThroughIpc(): Promise<
      ReturnType<typeof decodeIpcAppError>
    > {
      const electron = await import('electron');
      const { registerWorkspaceHandlers } =
        await import('../../ipc/workspaces');
      const handlers = new Map<
        string,
        (event: unknown, request: unknown) => Promise<unknown>
      >();
      const handle = jest
        .spyOn(electron.ipcMain, 'handle')
        .mockImplementation(((
          channel: string,
          handler: (event: unknown, request: unknown) => Promise<unknown>,
        ) => {
          handlers.set(channel, handler);
        }) as never);
      const mockedRegister = jest.mocked(registerIpcHandler);
      const previousImpl = mockedRegister.getMockImplementation();
      mockedRegister.mockImplementation(
        jest.requireActual<{ registerIpcHandler: typeof registerIpcHandler }>(
          '../../ipc/register',
        ).registerIpcHandler,
      );
      try {
        registerWorkspaceHandlers(() => null, {
          dispatcher: {
            instruction: () => Promise.reject(new Error('Decided in process.')),
          } as never,
          resolveCaller: () => windowCaller,
        });
      } finally {
        if (previousImpl) mockedRegister.mockImplementation(previousImpl);
        else mockedRegister.mockReset();
        handle.mockRestore();
      }
      const channel = IPC_CHANNELS.workspaceSetArchiveRetention;
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`${channel} handler missing`);
      const rejection = await handler(
        { sender: { id: 11, isDestroyed: (): boolean => false } },
        { workspaceId: 'golden-ws', archiveRetentionDays: 14 },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (!(rejection instanceof Error))
        throw new Error(`${channel} did not reject`);
      return decodeIpcAppError(
        formatIpcLegacyError(
          channel,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
    }

    // CAN-10276: neither presents as app.unexpected. A lost reply may have
    // been saved, so it's refresh-first; a save main never sent is the outage.
    it.each(['socket closed', 'unavailable', 'malformed answer'] as const)(
      "presents a window save's lost reply (%s) as external.state_changed through workspace:set-archive-retention",
      async (lost) => {
        const { sent, saves, unregister } = daemon({
          answer: () =>
            lost === 'socket closed'
              ? Promise.reject(new Error('socket closed'))
              : lost === 'unavailable'
                ? Promise.reject(
                    new CanopyClientError({
                      kind: 'unavailable',
                      message: 'The runtime is unavailable.',
                      retry: { kind: 'never' },
                    }),
                  )
                : Promise.resolve({ workspaceId: 'golden-ws' }),
        });
        try {
          const decoded = await retentionThroughIpc();
          expect(decoded?.appError).toMatchObject({
            code: 'external.state_changed',
          });
          expect(decoded?.operationFailure).toEqual({
            status: 'unavailable',
            retry: { kind: 'after_refresh', resource: 'workspaces' },
          });
          expect(sent).toHaveLength(1);
          expect(saves).toHaveLength(1);
        } finally {
          unregister();
        }
      },
    );

    it('presents a window save refused unsent for an unregistered route as external.background_service_unavailable through workspace:set-archive-retention', async () => {
      const decoded = await retentionThroughIpc();
      expect(decoded?.appError).toMatchObject({
        code: 'external.background_service_unavailable',
      });
      expect(decoded?.operationFailure).toEqual({
        status: 'unavailable',
        retry: { kind: 'after_refresh', resource: 'workspaces' },
      });
    });

    it.each([
      ['an older daemon', []],
      ['an attached non-peer', ['core.workspace.retention.update']],
    ] as const)(
      'presents a window save refused unsent by %s as external.background_service_unavailable through workspace:set-archive-retention',
      async (_label, offered) => {
        const { sent, saves, unregister } = daemon({ offered });
        try {
          const decoded = await retentionThroughIpc();
          expect(decoded?.appError).toMatchObject({
            code: 'external.background_service_unavailable',
          });
          expect(decoded?.operationFailure).toEqual({
            status: 'capability_unavailable',
            retry: { kind: 'never' },
          });
          expect(sent).toEqual([]);
          expect(saves).toEqual([]);
        } finally {
          unregister();
        }
      },
    );

    it('keeps the typed retention refusals for IPC and the daemon payload for wire callers', async () => {
      const refusal = {
        kind: 'failed_precondition',
        message: 'Cowork retention is managed through cowork settings',
        details: { reason: 'cowork_workspace' },
        retry: { kind: 'never' },
      } as const;
      const { sent, unregister } = daemon({
        answer: () => Promise.reject(new CanopyClientError(refusal)),
      });
      try {
        const ipcRefusal = await ipc(windowCaller)
          .updateRetention({
            workspaceId: 'golden-ws',
            patch: { archiveRetentionDays: 14 },
            source: 'workspace_settings',
          })
          .catch((error: unknown) => error);
        expect(ipcRefusal).toBeInstanceOf(WorkspaceRetentionRefusedError);
        expect(ipcRefusal).toMatchObject({
          reason: 'unsupported-for-cowork',
          message: refusal.message,
        });
        await expect(wire(relayCaller, 'relay-key')).rejects.toMatchObject({
          payload: refusal,
        });
        expect(sent).toHaveLength(2);
      } finally {
        unregister();
      }
    });

    it("keeps the daemon's in-progress answer to a forwarded key, as the in-process decision gave it", async () => {
      const inProgress = {
        kind: 'unavailable',
        code: 'core.workspace.requestInProgress',
        message: 'This request is still in progress.',
        retry: { kind: 'same_idempotency_key' },
      } as const;
      const { sent, saves, unregister } = daemon({
        answer: () => Promise.reject(new CanopyClientError(inProgress)),
      });
      try {
        await expect(wire(relayCaller, 'relay-key')).rejects.toMatchObject({
          payload: inProgress,
        });
        // An unkeyed IPC save's fresh key can't be in progress: the answer
        // leaves its outcome unknown.
        await expect(
          ipc(windowCaller).updateRetention({
            workspaceId: 'golden-ws',
            patch: { archiveRetentionDays: 14 },
            source: 'workspace_settings',
          }),
        ).rejects.toMatchObject({
          payload: {
            message:
              'This change may have been saved. Check the project before trying again.',
            retry: { kind: 'after_refresh', resource: 'workspaces' },
          },
        });
        expect(sent).toHaveLength(2);
        expect(saves).toHaveLength(2);
      } finally {
        unregister();
      }
    });

    it('refuses an overlapping same-key retry at once, unsent, with the in-progress answer, while a new key still finds the hold busy', async () => {
      const answer = {
        workspaceId: 'golden-ws',
        activityBaselineRecorded: true,
      };
      const inProgress = {
        kind: 'unavailable',
        code: 'core.workspace.requestInProgress',
        message: 'This request is still in progress.',
        retry: { kind: 'same_idempotency_key' },
      } as const;
      const keyReused = {
        kind: 'conflict',
        code: 'core.workspace.idempotencyKeyReused',
        message: 'This request was already completed with different details.',
        retry: { kind: 'never' },
      } as const;
      const releases: (() => void)[] = [];
      const { sent, unregister } = daemon({
        answer: () =>
          new Promise<unknown>((resolve) => {
            releases.push(() => resolve(answer));
          }),
      });
      const settled = (): Promise<void> =>
        new Promise((resolve) => setImmediate(resolve));
      const keyedIpc = (archiveRetentionDays = 14): Promise<unknown> =>
        ipc(windowCaller).updateRetention({
          workspaceId: 'golden-ws',
          patch: { archiveRetentionDays },
          source: 'workspace_settings',
          idempotencyKey: 'relay-key',
        });
      try {
        const attempt = wire(relayCaller, 'relay-key');
        // Overlapping before the first attempt's session is even open.
        await expect(wire(relayCaller, 'relay-key')).rejects.toMatchObject({
          payload: inProgress,
        });
        await settled();
        expect(sent).toHaveLength(1);
        await expect(wire(relayCaller, 'relay-key')).rejects.toMatchObject({
          payload: inProgress,
        });
        // The receipt's fingerprint leaves the expected revision out.
        await expect(
          wire(relayCaller, 'relay-key', { archiveRetentionDays: 14 }, 9),
        ).rejects.toMatchObject({ payload: inProgress });
        // The key with another patch is reused, as the daemon's receipt says.
        await expect(
          wire(relayCaller, 'relay-key', { archiveRetentionDays: 30 }),
        ).rejects.toMatchObject({ payload: keyReused });
        await expect(wire(relayCaller, 'other-key')).rejects.toMatchObject({
          payload: { details: { reason: 'retention_busy' } },
        });
        // The same raw key from another principal is another request.
        await expect(keyedIpc()).rejects.toMatchObject({
          name: 'WorkspaceRetentionRefusedError',
          reason: 'retention-busy',
        });
        expect(sent).toHaveLength(1);
        releases.shift()?.();
        await expect(attempt).resolves.toEqual(answer);

        // A keyed IPC save's overlapping retry gets the same answer.
        const ipcAttempt = keyedIpc();
        await settled();
        expect(sent).toHaveLength(2);
        await expect(keyedIpc()).rejects.toMatchObject({ payload: inProgress });
        await expect(keyedIpc(30)).rejects.toMatchObject({
          payload: keyReused,
        });
        expect(sent).toHaveLength(2);
        releases.shift()?.();
        await expect(ipcAttempt).resolves.toEqual(answer);

        // Once settled, the same key is sent again for the daemon's receipt.
        const resent = wire(relayCaller, 'relay-key');
        await settled();
        releases.shift()?.();
        await expect(resent).resolves.toEqual(answer);
        const forwarded = forwardedIdempotencyKey(relayCaller, 'relay-key');
        expect(sent.map(({ idempotencyKey }) => idempotencyKey)).toEqual([
          forwarded,
          forwardedIdempotencyKey(windowCaller, 'relay-key'),
          forwarded,
        ]);
      } finally {
        for (const release of releases) release();
        unregister();
      }
    });

    it('refuses a save still waiting for the hold, unsent, once its route is unregistered or replaced', async () => {
      for (const replace of [false, true]) {
        const { sent, session, unregister } = daemon();
        let unlock: (() => void) | undefined;
        const unlocked = new Promise<void>((resolve) => {
          unlock = resolve;
        });
        let locked: (() => void) | undefined;
        const lockHeld = new Promise<void>((resolve) => {
          locked = resolve;
        });
        const lock = withArchivedWorkspaceOperationLock('golden-ws', () => {
          locked?.();
          return unlocked;
        });
        await lockHeld;
        const queued = routeWorkspaceRetentionUpdate(
          retentionRequest,
          windowCaller,
          typedRefusal,
        ).catch((error: unknown) => error);
        unregister();
        const replacement = replace ? daemon() : undefined;
        try {
          unlock?.();
          await lock;
          const refusal = await queued;
          expect(refusal).toMatchObject({
            payload: {
              kind: 'unavailable',
              retry: { kind: 'after_refresh', resource: 'workspaces' },
            },
          });
          expect(readErrorClassification(refusal)?.code).toBe(
            'external.background_service_unavailable',
          );
          expect(session).not.toHaveBeenCalled();
          expect(sent).toEqual([]);
          if (replacement) expect(replacement.session).not.toHaveBeenCalled();
        } finally {
          replacement?.unregister();
        }
      }
    });

    it('refuses an invalid patch, a busy retention lease and an unregistered route with nothing sent', async () => {
      const { sent, session, unregister } = daemon();
      try {
        await expect(
          ipc(windowCaller).updateRetention({
            workspaceId: 'golden-ws',
            patch: { archiveRetentionDays: -1 },
            source: 'workspace_settings',
          }),
        ).rejects.toMatchObject({
          name: 'WorkspaceRetentionRefusedError',
          reason: 'invalid-patch',
        });
        // A patch the wire can't carry, from a caller that skipped main's
        // validation, is refused untyped.
        await expect(
          sendWorkspaceRetentionUpdate({
            workspaceId: 'golden-ws',
            patch: { archiveRetentionDays: 1.5 },
          }),
        ).rejects.toMatchObject({
          payload: {
            kind: 'invalid_argument',
            details: { reason: 'invalid-patch' },
          },
        });
        const release = acquireWorkspaceArchiveRetentionLease('golden-ws');
        try {
          await expect(
            routeWorkspaceRetentionUpdate(
              retentionRequest,
              windowCaller,
              typedRefusal,
            ),
          ).rejects.toMatchObject({
            name: 'WorkspaceRetentionRefusedError',
            reason: 'retention-busy',
          });
          await expect(wire(relayCaller, 'relay-key')).rejects.toMatchObject({
            payload: { details: { reason: 'retention_busy' } },
          });
        } finally {
          release();
        }
        expect(session).not.toHaveBeenCalled();
        expect(sent).toEqual([]);
      } finally {
        unregister();
      }
      await expect(
        routeWorkspaceRetentionUpdate(retentionRequest, windowCaller, refused),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        },
      });
      await expect(wire(relayCaller, 'relay-key')).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        },
      });
    });

    it('keeps no in-process retention decider or projection in main', () => {
      const read = (file: string): string =>
        readFileSync(join(__dirname, '..', file), 'utf8');
      const retention = read('../lib/workspace-retention.ts');
      expect(retention).not.toContain('updateWorkspaceRetention');
      expect(retention).not.toContain('touchAllWorkspaceTargets');
      expect(retention).not.toContain('withW5Commit');
      expect(read('../lib/workspace-guarded-host.ts')).not.toContain(
        "takeWorkspaceMetadataProjection(\n      'core.workspace.retention.update'",
      );
      expect(read('workspace-guarded-dispatch.ts')).not.toContain(
        "'core.workspace.retention.update': projection",
      );
    });
  });

  describe('projects:save pipeline seen marks on the daemon (CAN-9912)', () => {
    const seenRequest = {
      workspaceId: 'golden-ws',
      worktreeId: 'golden-wt',
      expectedCreatedAt: '2026-01-01T00:00:00.000Z',
      seen: ['exec-1', 'exec-2'],
      unseen: ['exec-0'],
    } as const;

    it.each(['darwin', 'linux', 'win32'] as const)(
      'routes window and Remote Control bridge seen-mark writes on %s, notifies foreign activity only after commit, and keeps no main write',
      async (platform) => {
        const { recordSidebarPipelineResultsSeen } =
          await import('../../lib/sidebar-save-adapter');
        const foreignActivity =
          await import('../../services/foreign-activity-sources');
        const markForeign = jest
          .spyOn(foreignActivity, 'markForeignPipelineResultsSeen')
          .mockImplementation(() => undefined);
        const sent: Array<{
          operation: string;
          params: unknown;
          idempotencyKey: string;
        }> = [];
        const saves: Array<{ operation: string; workspaceId: string }> = [];
        const unregister = registerDaemonWorktreeSettingsRoute(
          createDaemonWorktreeSettingsRoute({
            platform,
            reachable: () => true,
            session: () =>
              Promise.resolve({
                signal: new AbortController().signal,
                manifest: {
                  has: (kind: string, name: string) =>
                    kind === 'operations' &&
                    name === 'core.worktree.pipelineResults.markSeen',
                },
                instruction: (
                  operation: string,
                  params: unknown,
                  call: { metadata: { idempotencyKey: string } },
                ) => {
                  sent.push({
                    operation,
                    params,
                    idempotencyKey: call.metadata.idempotencyKey,
                  });
                  return Promise.resolve({ newlySeen: ['exec-1'] });
                },
              } as unknown as DaemonWorktreeSettingsClient),
            unreachableReason: () => null,
            readWorktreeRevision: () => Promise.resolve(null),
            afterSave: (save) => {
              saves.push(save);
            },
          }),
        );
        try {
          const bridge = bridgeCaller(new FakeSender(12), 'controller');
          for (const caller of [windowCaller, bridge]) {
            await recordSidebarPipelineResultsSeen({
              source: 'projects_save',
              workspaceId: seenRequest.workspaceId,
              worktreeId: seenRequest.worktreeId,
              createdAt: seenRequest.expectedCreatedAt,
              change: {
                source: 'sidebar_save',
                seen: [...seenRequest.seen],
                unseen: [...seenRequest.unseen],
              },
              markPipelineResultsSeen: (update) =>
                routeWorktreePipelineResultsMarkSeen(update, caller),
            });
          }
          expect(sent).toHaveLength(2);
          expect(sent[0]?.operation).toBe(
            'core.worktree.pipelineResults.markSeen',
          );
          expect(sent[0]?.params).toMatchObject({
            workspaceId: seenRequest.workspaceId,
            worktreeId: seenRequest.worktreeId,
            expectedCreatedAt: seenRequest.expectedCreatedAt,
            seen: [...seenRequest.seen],
            unseen: [...seenRequest.unseen],
            _meta: { idempotencyKey: sent[0]?.idempotencyKey },
          });
          expect(saves).toEqual([
            {
              operation: 'core.worktree.pipelineResults.markSeen',
              workspaceId: 'golden-ws',
            },
            {
              operation: 'core.worktree.pipelineResults.markSeen',
              workspaceId: 'golden-ws',
            },
          ]);
          expect(markForeign.mock.calls).toEqual([
            ['golden-ws', 'golden-wt', ['exec-1']],
            ['golden-ws', 'golden-wt', ['exec-1']],
          ]);
        } finally {
          unregister();
          markForeign.mockRestore();
        }
      },
    );

    it('fails closed on daemon outage, unadvertised op, non-IPC caller, read-only scope, and daemon refusal with no main write', async () => {
      const { recordSidebarPipelineResultsSeen } =
        await import('../../lib/sidebar-save-adapter');
      const foreignActivity =
        await import('../../services/foreign-activity-sources');
      const markForeign = jest
        .spyOn(foreignActivity, 'markForeignPipelineResultsSeen')
        .mockImplementation(() => undefined);
      const session = jest.fn<Promise<DaemonWorktreeSettingsClient>, []>();
      const unregisterLatched = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'darwin',
          reachable: () => false,
          session,
          unreachableReason: () => 'host_unavailable',
          readWorktreeRevision: () => Promise.resolve(null),
        }),
      );
      try {
        await expect(
          recordSidebarPipelineResultsSeen({
            source: 'projects_save',
            workspaceId: seenRequest.workspaceId,
            worktreeId: seenRequest.worktreeId,
            createdAt: seenRequest.expectedCreatedAt,
            change: { source: 'sidebar_save', seen: ['exec-1'], unseen: [] },
            markPipelineResultsSeen: (update) =>
              routeWorktreePipelineResultsMarkSeen(update, windowCaller),
          }),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
            details: { reason: 'latched', effects: 'none' },
            retry: { kind: 'same_request' },
          },
        });
        await expect(
          routeWorktreePipelineResultsMarkSeen(
            seenRequest,
            PIPELINE_DEFINITION_AGENT_CALLER,
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          sendWorktreePipelineResultsMarkSeen({
            ...seenRequest,
            workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
          }),
        ).rejects.toMatchObject({
          reason: 'read-only-scope',
        });
        expect(session).not.toHaveBeenCalled();
        expect(markForeign).not.toHaveBeenCalled();
      } finally {
        unregisterLatched();
      }

      const unregisterRefusal = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'win32',
          reachable: () => true,
          session: () =>
            Promise.resolve({
              signal: new AbortController().signal,
              manifest: {
                has: (kind: string, name: string) =>
                  kind === 'operations' &&
                  name === 'core.worktree.pipelineResults.markSeen',
              },
              instruction: () =>
                Promise.reject(
                  new CanopyOperationError({
                    kind: 'not_found',
                    code: 'core.worktree.notFound',
                    message:
                      'Worktree golden-wt not found in project golden-ws',
                    details: { reason: 'not-found' },
                    retry: { kind: 'never' },
                  }),
                ),
            } as unknown as DaemonWorktreeSettingsClient),
          unreachableReason: () => null,
          readWorktreeRevision: () => Promise.resolve(null),
        }),
      );
      try {
        await expect(
          recordSidebarPipelineResultsSeen({
            source: 'projects_save',
            workspaceId: seenRequest.workspaceId,
            worktreeId: seenRequest.worktreeId,
            createdAt: seenRequest.expectedCreatedAt,
            change: { source: 'sidebar_save', seen: ['exec-1'], unseen: [] },
            markPipelineResultsSeen: (update) =>
              routeWorktreePipelineResultsMarkSeen(update, windowCaller),
          }),
        ).rejects.toMatchObject({
          reason: 'not-found',
        });
        expect(markForeign).not.toHaveBeenCalled();
      } finally {
        unregisterRefusal();
      }

      const unregisterUnadvertised = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'win32',
          reachable: () => true,
          session: () =>
            Promise.resolve({
              signal: new AbortController().signal,
              manifest: { has: () => false },
              instruction: jest.fn(),
            } as unknown as DaemonWorktreeSettingsClient),
          unreachableReason: () => null,
          readWorktreeRevision: () => Promise.resolve(null),
        }),
      );
      try {
        await expect(
          recordSidebarPipelineResultsSeen({
            source: 'projects_save',
            workspaceId: seenRequest.workspaceId,
            worktreeId: seenRequest.worktreeId,
            createdAt: seenRequest.expectedCreatedAt,
            change: { source: 'sidebar_save', seen: ['exec-1'], unseen: [] },
            markPipelineResultsSeen: (update) =>
              routeWorktreePipelineResultsMarkSeen(update, windowCaller),
          }),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        expect(markForeign).not.toHaveBeenCalled();
      } finally {
        unregisterUnadvertised();
        markForeign.mockRestore();
      }

      const adapter = readFileSync(
        join(__dirname, '../../lib/sidebar-save-adapter.ts'),
        'utf8',
      );
      expect(adapter).not.toContain('applyWorktreeListUpdate');
      expect(adapter).not.toContain("kind: 'pipelineResults.markSeen'");
    });
  });

  it.each(['latched', 'connection_lost'] as const)(
    'presents %s daemon outages as external.background_service_unavailable through registered worktree settings and retention IPC handlers',
    async (outage) => {
      const electron = await import('electron');
      const { registerWorktreeHandlers } = await import('../../ipc/worktrees');
      const { registerWorkspaceHandlers } =
        await import('../../ipc/workspaces');
      const handlers = new Map<
        string,
        (event: unknown, request: unknown) => Promise<unknown>
      >();
      const handle = jest
        .spyOn(electron.ipcMain, 'handle')
        .mockImplementation(((
          channel: string,
          handler: (event: unknown, request: unknown) => Promise<unknown>,
        ) => {
          handlers.set(channel, handler);
        }) as never);
      const instruction = jest.fn(() =>
        Promise.reject(new Error('unexpected in-process fallback')),
      );
      const afterSave = jest.fn(() => Promise.resolve());
      const unregister = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'darwin',
          reachable: () => outage !== 'latched',
          session: () => Promise.reject(new Error(`daemon ${outage}`)),
          unreachableReason: () =>
            outage === 'latched' ? null : 'connection_lost',
          readWorktreeRevision: () => Promise.resolve(null),
          afterSave,
        }),
      );
      try {
        const actualRegister = jest.requireActual<{
          registerIpcHandler: typeof registerIpcHandler;
        }>('../../ipc/register');
        const mockedRegister = jest.mocked(registerIpcHandler);
        const previousImpl = mockedRegister.getMockImplementation();
        mockedRegister.mockImplementation(actualRegister.registerIpcHandler);
        try {
          registerWorktreeHandlers(() => null, {
            dispatcher: { instruction } as never,
            resolveCaller: () => windowCaller,
          });
          registerWorkspaceHandlers(() => null, {
            dispatcher: { instruction } as never,
            resolveCaller: () => windowCaller,
          });
        } finally {
          if (previousImpl) {
            mockedRegister.mockImplementation(previousImpl);
          } else {
            mockedRegister.mockReset();
          }
          handle.mockRestore();
        }
        const ipcEvent = {
          sender: { id: 11, isDestroyed: (): boolean => false },
        };
        const cases: readonly (readonly [string, unknown])[] = [
          [
            IPC_CHANNELS.worktreeSetPinned,
            { projectId: 'golden-ws', worktreeId: 'golden-wt', pinned: true },
          ],
          [IPC_CHANNELS.worktreeReorder, moveRequest],
          [
            IPC_CHANNELS.workspaceSetArchiveRetention,
            { workspaceId: 'golden-ws', archiveRetentionDays: 14 },
          ],
        ];
        for (const [channel, request] of cases) {
          const handler = handlers.get(channel);
          if (!handler) throw new Error(`${channel} handler missing`);
          const rejection = await handler(ipcEvent, request).then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(rejection).toBeInstanceOf(Error);
          if (!(rejection instanceof Error)) continue;
          const decoded = decodeIpcAppError(
            formatIpcLegacyError(
              channel,
              `${rejection.name}: ${rejection.message}`,
            ),
          );
          expect(decoded?.appError).toMatchObject({
            code: 'external.background_service_unavailable',
          });
          expect(decoded?.operationFailure).toEqual({
            status: 'unavailable',
            code: WORKTREE_SETTINGS_DAEMON_UNAVAILABLE_CODE,
            retry: { kind: 'same_request' },
            effects: 'none',
          });
        }
        expect(instruction).not.toHaveBeenCalled();
        expect(afterSave).not.toHaveBeenCalled();
      } finally {
        unregister();
      }
    },
  );

  // CAN-10276: a lost reply may have landed, so it presents refresh-first;
  // a default plugins save refused before the send presents as the outage.
  // Neither falls through to app.unexpected.
  it.each(['darwin', 'linux', 'win32'] as const)(
    'presents worktree settings and default plugins lost replies as external.state_changed and plugin outages as external.background_service_unavailable on %s',
    async (platform) => {
      const electron = await import('electron');
      const { registerWorktreeHandlers } = await import('../../ipc/worktrees');
      const { registerWorkspaceHandlers } =
        await import('../../ipc/workspaces');
      const handlers = new Map<
        string,
        (event: unknown, request: unknown) => Promise<unknown>
      >();
      const handle = jest
        .spyOn(electron.ipcMain, 'handle')
        .mockImplementation(((
          channel: string,
          handler: (event: unknown, request: unknown) => Promise<unknown>,
        ) => {
          handlers.set(channel, handler);
        }) as never);
      const dispatcherInstruction = jest.fn(() =>
        Promise.reject(new Error('unexpected in-process fallback')),
      );
      const mockedRegister = jest.mocked(registerIpcHandler);
      const previousImpl = mockedRegister.getMockImplementation();
      mockedRegister.mockImplementation(
        jest.requireActual<{ registerIpcHandler: typeof registerIpcHandler }>(
          '../../ipc/register',
        ).registerIpcHandler,
      );
      try {
        registerWorktreeHandlers(() => null, {
          dispatcher: { instruction: dispatcherInstruction } as never,
          resolveCaller: () => windowCaller,
        });
        registerWorkspaceHandlers(() => null, {
          dispatcher: { instruction: dispatcherInstruction } as never,
          resolveCaller: () => windowCaller,
        });
        registerRecommendedConnectorsHandlers({
          dispatcher: { instruction: dispatcherInstruction } as never,
          resolveCaller: () => windowCaller,
        });
      } finally {
        if (previousImpl) mockedRegister.mockImplementation(previousImpl);
        else mockedRegister.mockReset();
        handle.mockRestore();
      }
      const ipcEvent = {
        sender: { id: 11, isDestroyed: (): boolean => false },
      };
      const invoke = async (
        channel: string,
        request: unknown,
      ): Promise<ReturnType<typeof decodeIpcAppError>> => {
        const handler = handlers.get(channel);
        if (!handler) throw new Error(`${channel} handler missing`);
        const rejection = await handler(ipcEvent, request).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(rejection).toBeInstanceOf(Error);
        return rejection instanceof Error
          ? decodeIpcAppError(
              formatIpcLegacyError(
                channel,
                `${rejection.name}: ${rejection.message}`,
              ),
            )
          : undefined;
      };
      const lost = jest.fn(() =>
        Promise.reject(new Error('connection closed before the reply')),
      );
      const client: DaemonWorktreeSettingsClient = {
        instruction: lost as never,
        signal: new AbortController().signal,
        manifest: {
          has: (): boolean => true,
          schemaRevisions: new Map([['core.worktree.update', 3]]),
        },
      };
      const afterSave = jest.fn(() => Promise.resolve());
      const pluginsSession = jest.fn(() =>
        Promise.reject(new Error('daemon connection_lost')),
      );
      let reachable = true;
      const route = createDaemonWorktreeSettingsRoute({
        platform,
        reachable: () => reachable,
        session: () => Promise.resolve(client),
        pluginsSession,
        unreachableReason: () => 'connection_lost',
        readWorktreeRevision: () =>
          Promise.resolve({ status: 'eligible', revision: 3 } as never),
        afterSave,
      });
      const unregister = registerDaemonWorktreeSettingsRoute(route);
      try {
        // worktree:set-pinned, sent and its reply lost: refresh first.
        const pinned = await invoke(IPC_CHANNELS.worktreeSetPinned, {
          projectId: 'golden-ws',
          worktreeId: 'golden-wt',
          pinned: true,
        });
        expect(pinned?.appError).toMatchObject({
          code: 'external.state_changed',
        });
        expect(pinned?.operationFailure).toMatchObject({
          status: 'unavailable',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        });
        expect(lost).toHaveBeenCalledTimes(1);
        expect(afterSave).toHaveBeenCalledWith({
          operation: 'core.worktree.update',
          workspaceId: 'golden-ws',
        });
        // worktree:reorder shares the send: the same refresh-first answer.
        const moved = await invoke(IPC_CHANNELS.worktreeReorder, moveRequest);
        expect(moved?.appError).toMatchObject({
          code: 'external.state_changed',
        });
        expect(lost).toHaveBeenCalledTimes(2);
        // workspace:save-default-plugins, unreachable then latched: never
        // sent, the coded outage with the held key's same-key retry.
        const save = {
          projectId: 'golden-ws',
          defaultPluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          },
        };
        for (const latched of [false, true]) {
          reachable = !latched;
          const plugins = await invoke(
            IPC_CHANNELS.workspaceSaveDefaultPlugins,
            save,
          );
          expect(plugins?.appError).toMatchObject({
            code: 'external.background_service_unavailable',
          });
          expect(plugins?.operationFailure).toEqual({
            status: 'unavailable',
            retry: { kind: 'same_idempotency_key' },
          });
        }
        expect(pluginsSession).toHaveBeenCalledTimes(1);
        expect(lost).toHaveBeenCalledTimes(2);
        expect(dispatcherInstruction).not.toHaveBeenCalled();
        // workspace:save-default-plugins sent and its reply lost, through
        // the registered handler: refresh-first only, the held key never
        // shown to the window, and a same retry reuses it inside main.
        reachable = true;
        const prepare = jest
          .spyOn(WorkspacePersistence, 'prepareDaemonPluginDefaultsSave')
          .mockResolvedValue('golden-preimage');
        const spies = [
          prepare,
          jest
            .spyOn(WorkspacePersistence, 'prepareDaemonLegacyAccountSave')
            .mockResolvedValue('golden-preimage'),
          jest
            .spyOn(WebCoreCalls, 'requireRecommendationAccount')
            .mockResolvedValue('golden-account'),
          jest
            .spyOn(WebCoreCalls, 'isRecommendationAccount')
            .mockReturnValue(true),
          jest
            .spyOn(CanopyCloudAccountStore, 'withSignedInCanopyCloudAccount')
            .mockImplementation(((_check: unknown, run: () => unknown) =>
              run()) as never),
          jest
            .spyOn(DaemonMcpCuratedRoute, 'selectDaemonMcpCuratedPeer')
            .mockReturnValue(true),
          jest
            .spyOn(DaemonMcpCuratedRoute, 'onDaemonSession')
            .mockImplementation((async (
              run: (session: unknown) => Promise<unknown>,
            ) => {
              // The lost connection aborts the catalog session too, which
              // tags the save's error unreachable.
              try {
                return await run({ manifest: { has: (): boolean => true } });
              } catch (error) {
                throw markUnreachable(error, 'connection_lost');
              }
            }) as never),
          jest
            .spyOn(WorkspacePluginDefaults, 'prepareLegacyMcpAccountAdd')
            .mockResolvedValue({
              kind: 'save',
              next: save.defaultPluginSelections,
            } as never),
        ];
        const sentKeys = (): unknown[] =>
          lost.mock.calls.map(
            (call) =>
              (
                call as unknown[] as [
                  unknown,
                  { _meta: { idempotencyKey: string } },
                ]
              )[1]._meta.idempotencyKey,
          );
        const unregisterSent = registerDaemonWorktreeSettingsRoute(
          createDaemonWorktreeSettingsRoute({
            platform,
            session: () => Promise.resolve(client),
            pluginsSession: () => Promise.resolve(client),
            unreachableReason: () => null,
            readWorktreeRevision: () => Promise.resolve(null),
          }),
        );
        try {
          for (const attempt of [1, 2]) {
            const lostPlugins = await invoke(
              IPC_CHANNELS.workspaceSaveDefaultPlugins,
              save,
            );
            expect(lostPlugins?.appError).toMatchObject({
              code: 'external.state_changed',
            });
            expect(lostPlugins?.operationFailure).toEqual({
              status: 'unavailable',
              retry: { kind: 'after_refresh', resource: 'workspaces' },
            });
            const [key] = sentKeys().slice(-1);
            expect(JSON.stringify(lostPlugins)).not.toContain(String(key));
            expect(JSON.stringify(lostPlugins)).not.toContain(
              'connection closed',
            );
            expect(sentKeys()).toHaveLength(2 + attempt);
          }
          expect(new Set(sentKeys().slice(2)).size).toBe(1);
          expect(prepare).toHaveBeenCalledTimes(1);
          // A recommended connector's Use here on legacy account refs saves
          // through the same route: its lost reply stays refresh-first
          // instead of a failed project's rebuilt payload.
          const useHere = await invoke(
            IPC_CHANNELS.recommendedConnectorsUseHere,
            {
              accountKey: 'a'.repeat(64),
              projectId: 'golden-ws',
              ref: { serverId: 'linear', configId: 'cfg-1' },
              replaceConfigIds: [],
              expectedOwner: { organizationId: 'org-1', projectId: 'p-1' },
            },
          );
          expect(useHere?.appError).toMatchObject({
            code: 'external.state_changed',
          });
          // The same defaults as the held save: one more send on its key.
          expect(
            WorkspacePluginDefaults.prepareLegacyMcpAccountAdd,
          ).toHaveBeenCalledTimes(1);
          expect(sentKeys()).toHaveLength(5);
          expect(new Set(sentKeys().slice(2)).size).toBe(1);
        } finally {
          unregisterSent();
          for (const spy of spies) spy.mockRestore();
        }
        // Every daemon session busy: nothing sent, and retryable (the
        // daemon may be healthy) instead of the outage's Restart the app.
        const unregisterBusy = registerDaemonWorktreeSettingsRoute(
          createDaemonWorktreeSettingsRoute({
            platform,
            session: () => Promise.resolve(client),
            pluginsSession: () => Promise.reject(electronDaemonRefusal()),
            unreachableReason: daemonUnreachableReason,
            refused: isElectronDaemonRefusal,
            readWorktreeRevision: () => Promise.resolve(null),
          }),
        );
        try {
          const busy = await invoke(
            IPC_CHANNELS.workspaceSaveDefaultPlugins,
            save,
          );
          expect(busy?.appError).toMatchObject({
            code: 'external.service_unavailable',
          });
          expect(busy?.operationFailure).toEqual({
            status: 'unavailable',
            retry: { kind: 'same_idempotency_key' },
          });
          expect(sentKeys()).toHaveLength(5);
          expect(dispatcherInstruction).not.toHaveBeenCalled();
        } finally {
          unregisterBusy();
        }
      } finally {
        unregister();
      }
    },
  );

  // CAN-10590: a daemon advertising useHere revision 2 resolves stored
  // legacy account refs itself, for the fenced account main names, so main
  // sends every add. Below it, or where main reads the account list in
  // process, main keeps deciding a legacy add on its own read.
  it("sends use here directly with the fenced account to a resolving daemon, and keeps the legacy decision for an older daemon or main's own list", async () => {
    const electron = await import('electron');
    const { registerRecommendedConnectorsHandlers } =
      await import('../../ipc/recommended-connectors');
    const handlers = new Map<
      string,
      (event: unknown, request: unknown) => Promise<unknown>
    >();
    const handle = jest.spyOn(electron.ipcMain, 'handle').mockImplementation(((
      channel: string,
      handler: (event: unknown, request: unknown) => Promise<unknown>,
    ) => {
      handlers.set(channel, handler);
    }) as never);
    const mockedRegister = jest.mocked(registerIpcHandler);
    const previousImpl = mockedRegister.getMockImplementation();
    mockedRegister.mockImplementation(
      jest.requireActual<{ registerIpcHandler: typeof registerIpcHandler }>(
        '../../ipc/register',
      ).registerIpcHandler,
    );
    try {
      registerRecommendedConnectorsHandlers({
        dispatcher: { instruction: jest.fn() } as never,
        resolveCaller: () => windowCaller,
      });
    } finally {
      if (previousImpl) mockedRegister.mockImplementation(previousImpl);
      else mockedRegister.mockReset();
      handle.mockRestore();
    }
    const useHere = handlers.get(IPC_CHANNELS.recommendedConnectorsUseHere);
    if (!useHere) throw new Error('use-here handler missing');
    let revision = 2;
    const instruction = jest.fn(() => Promise.resolve({ outcome: 'added' }));
    const routeSelected = jest
      .spyOn(DaemonMcpAccountRoute, 'isDaemonMcpAccountReadRouteSelected')
      .mockReturnValue(true);
    let decided: unknown;
    // The project as main reads it: still the owner the request names.
    let owner = { organizationId: 'ORG-1', projectId: 'p-1' };
    const spies = [
      routeSelected,
      jest
        .spyOn(WorkspacePersistence, 'prepareDaemonPluginDefaultsSave')
        .mockImplementation((_workspaceId, change) => {
          // The stored bytes hold a legacy ref.
          decided =
            typeof change === 'function'
              ? change(
                  {
                    version: 1,
                    type: 'multi-repo',
                    repos: [],
                    owner: {
                      type: 'organization',
                      ...owner,
                      instanceId: 'instance-1',
                      bindingGeneration: 1,
                    },
                  } as never,
                  { holdsLegacyAccountMcpRefs: true },
                )
              : change;
          return Promise.resolve('golden-preimage');
        }),
      jest
        .spyOn(WebCoreCalls, 'requireRecommendationAccount')
        .mockResolvedValue('golden-account'),
      jest.spyOn(WebCoreCalls, 'isRecommendationAccount').mockReturnValue(true),
      jest
        .spyOn(CanopyCloudAccountStore, 'withSignedInCanopyCloudAccount')
        .mockImplementation(((
          accepts: (signedIn: { accountId: string; apiKey: string }) => boolean,
          run: () => unknown,
        ) =>
          accepts({ accountId: 'fenced-account', apiKey: 'k' })
            ? run()
            : undefined) as never),
      jest
        .spyOn(DaemonMcpCuratedRoute, 'selectDaemonMcpCuratedPeer')
        .mockReturnValue(true),
      jest
        .spyOn(DaemonMcpCuratedRoute, 'onDaemonSession')
        .mockImplementation((async (
          run: (session: unknown) => Promise<unknown>,
        ) =>
          run({
            instruction,
            signal: new AbortController().signal,
            manifest: {
              has: (): boolean => true,
              schemaRevisions: new Map([
                ['core.catalog.recommendedConnectors.useHere', revision],
              ]),
            },
          })) as never),
      jest
        .spyOn(WorkspacePluginDefaults, 'prepareLegacyMcpAccountAdd')
        .mockResolvedValue({ kind: 'skipped', skipped: 'alreadySelected' }),
      jest
        .spyOn(WorktreeSettingsAccess, 'afterSave')
        .mockResolvedValue(undefined),
    ];
    const request = {
      accountKey: 'a'.repeat(64),
      projectId: 'golden-ws',
      ref: { serverId: 'linear', configId: 'cfg-1' },
      replaceConfigIds: [],
      expectedOwner: { organizationId: 'org-1', projectId: 'p-1' },
    };
    const ipcEvent = { sender: { id: 11, isDestroyed: (): boolean => false } };
    try {
      await expect(useHere(ipcEvent, request)).resolves.toMatchObject({
        ok: true,
        outcome: 'added',
      });
      expect(
        WorkspacePluginDefaults.prepareLegacyMcpAccountAdd,
      ).not.toHaveBeenCalled();
      expect(decided).toBe(WorkspacePersistence.NORMALIZE_PROJECT_CHATS);
      expect(instruction).toHaveBeenCalledWith(
        'core.catalog.recommendedConnectors.useHere',
        request,
        expect.objectContaining({
          metadata: {
            pluginDefaultsPreimage: 'golden-preimage',
            expectedCloudAccountId: 'fenced-account',
          },
        }),
      );
      // A project bound to another owner since the recommendation was read:
      // main normalizes none of its chats, and the daemon answers the add.
      for (const changed of [
        { organizationId: 'org-2', projectId: 'p-1' },
        { organizationId: 'org-1', projectId: 'p-2' },
      ]) {
        owner = changed;
        decided = undefined;
        instruction.mockClear();
        await useHere(ipcEvent, request);
        expect(decided).toBeNull();
        expect(instruction).toHaveBeenCalledTimes(1);
      }
      owner = { organizationId: 'org-1', projectId: 'p-1' };
      // An older daemon, or main reading the list in process: main decides.
      for (const older of [true, false]) {
        instruction.mockClear();
        revision = older ? 1 : 2;
        routeSelected.mockReturnValue(older);
        await expect(useHere(ipcEvent, request)).resolves.toMatchObject({
          ok: true,
          outcome: 'skipped',
        });
        expect(instruction).not.toHaveBeenCalled();
      }
      expect(
        WorkspacePluginDefaults.prepareLegacyMcpAccountAdd,
      ).toHaveBeenCalledTimes(2);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('keeps Cowork outage payloads unchanged and propagates a throwing successful Cowork afterSave once', async () => {
    const refreshError = new Error('cowork refresh failed');
    const afterSave = jest.fn(() => Promise.reject(refreshError));
    const instruction = jest.fn(() =>
      Promise.resolve({
        workspaceId: 'golden-ws',
        revision: 2,
        settings: {},
      }),
    );
    const unregisterOutage = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'darwin',
        reachable: () => false,
        session: jest.fn<Promise<DaemonWorktreeSettingsClient>, []>(),
        unreachableReason: () => 'host_unavailable',
        readWorktreeRevision: () => Promise.resolve(null),
      }),
    );
    try {
      const outageError = await routeCoworkSettingsUpdate(
        {
          workspaceId: 'golden-ws',
          settings: {},
          prepareSettings: () => Promise.resolve({}),
        },
        windowCaller,
        refused,
      ).catch((caught: unknown) => caught);
      expect(outageError).toBeInstanceOf(CanopyOperationError);
      if (outageError instanceof CanopyOperationError) {
        expect(outageError.payload.code).toBeUndefined();
        expect(outageError.payload.retry).toEqual({
          kind: 'same_idempotency_key',
        });
        expect(outageError.payload.details).toMatchObject({
          reason: 'latched',
        });
      }
    } finally {
      unregisterOutage();
    }

    const unregisterRefresh = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'darwin',
        reachable: () => true,
        session: () =>
          Promise.resolve({
            instruction,
            signal: new AbortController().signal,
            manifest: {
              has: (kind: string, name: string): boolean =>
                kind === 'operations' &&
                name === 'core.workspace.cowork.update',
            },
          } as unknown as DaemonWorktreeSettingsClient),
        unreachableReason: () => null,
        readWorktreeRevision: () => Promise.resolve(null),
        afterSave,
      }),
    );
    try {
      await expect(
        routeCoworkSettingsUpdate(
          {
            workspaceId: 'golden-ws',
            settings: {},
            prepareSettings: () => Promise.resolve({}),
          },
          windowCaller,
          refused,
        ),
      ).rejects.toBe(refreshError);
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(afterSave).toHaveBeenCalledTimes(1);
    } finally {
      unregisterRefresh();
    }
  });
});

describe('daemon speech models route and voice/dictation preferences single writer (CAN-9909)', () => {
  const localCaller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:voice-golden',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [
      'core.dictation.read',
      'core.dictation.write',
      'core.voice.read',
      'core.voice.write',
    ],
  };
  const remoteCaller: CanopyCallerDescriptor = {
    ...localCaller,
    principalId: 'remote-device:phone-golden',
    clientInstanceId: 'remote-session:phone-golden',
    interfaceKind: 'desktop',
  };
  const contextOf = (
    caller: CanopyCallerDescriptor,
  ): {
    readonly requestId: string;
    readonly caller: CanopyCallerDescriptor;
    readonly metadata: Record<string, never>;
    readonly signal: AbortSignal;
  } => ({
    requestId: 'voice-golden-req',
    caller,
    metadata: {},
    signal: new AbortController().signal,
  });

  const sampleDictationStatus = {
    state: 'notInstalled' as const,
    model: {
      id: 'moonshine-medium-streaming-en-v1',
      displayName: 'Moonshine Medium Streaming (English)',
      architecture: 'medium-streaming',
      language: 'en',
      sizeBytes: 1024,
      license: 'MIT',
    },
    progress: null,
    failure: null,
    sourceConfigured: true,
    extraFilesStored: false,
    revision: 1,
  };

  const sampleVoiceStatus = {
    state: 'notInstalled' as const,
    model: {
      id: 'kokoro-en-us-v1',
      displayName: 'Kokoro English Voices',
      language: 'en-US',
      sizeBytes: 2048,
      license: 'Apache-2.0',
      voices: [{ id: 'af_heart', label: 'Heart' }],
    },
    progress: null,
    failure: null,
    sourceConfigured: true,
    extraFilesStored: false,
    revision: 1,
  };

  it('selects darwin, linux, and win32 and declares all 8 operations on ELECTRON_DAEMON_DEFINITIONS', () => {
    expect(DAEMON_SPEECH_MODELS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(ELECTRON_DAEMON_DEFINITIONS.queries).toHaveProperty([
      'core.dictation.model.status.get',
    ]);
    expect(ELECTRON_DAEMON_DEFINITIONS.queries).toHaveProperty([
      'core.voice.model.status.get',
    ]);
    expect(ELECTRON_DAEMON_DEFINITIONS.queries).toHaveProperty([
      'core.voice.speech.availability.get',
    ]);
    for (const op of [
      'core.dictation.model.install',
      'core.dictation.model.install.cancel',
      'core.dictation.model.remove',
      'core.voice.model.install',
      'core.voice.model.install.cancel',
      'core.voice.model.remove',
    ]) {
      expect(ELECTRON_DAEMON_DEFINITIONS.instructions).toHaveProperty([op]);
    }
  });

  it('routes all 8 dictation and voice model operations to core-daemon and preserves typed errors', async () => {
    const queryOps: string[] = [];
    const instructionOps: string[] = [];
    const fakeClient: DaemonSpeechModelsClient = {
      query: ((op: string) => {
        queryOps.push(op);
        if (op === 'core.voice.speech.availability.get')
          return Promise.resolve({ available: true });
        return Promise.resolve(
          op === 'core.dictation.model.status.get'
            ? sampleDictationStatus
            : sampleVoiceStatus,
        );
      }) as DaemonSpeechModelsClient['query'],
      instruction: ((op: string) => {
        instructionOps.push(op);
        if (op === 'core.voice.model.install') {
          return Promise.reject(
            new CanopyClientError({
              kind: 'failed_precondition',
              code: 'core.voice.sourceUnavailable',
              message: 'No voice model source configured.',
              retry: { kind: 'never' },
            }),
          );
        }
        return Promise.resolve(
          op.startsWith('core.dictation.')
            ? sampleDictationStatus
            : sampleVoiceStatus,
        );
      }) as DaemonSpeechModelsClient['instruction'],
      signal: new AbortController().signal,
      manifest: {
        has: (kind, name): boolean =>
          kind === 'operations' &&
          (name.startsWith('core.dictation.model.') ||
            name.startsWith('core.voice.model.') ||
            name === 'core.voice.speech.availability.get'),
      },
    };

    const unregister = registerDaemonSpeechModelsRoute(
      createDaemonSpeechModelsRoute({
        platform: 'win32',
        reachable: () => true,
        session: () => Promise.resolve(fakeClient),
        unreachableReason: () => null,
        accountAdmission: {
          identity: () => Promise.resolve('account-a'),
          refused: () => false,
          fence: () => Promise.resolve('account-a@1'),
        },
      }),
    );
    try {
      const dictation = createCoreDictationAdapter();
      const voice = createCoreVoiceAdapter();

      await expect(
        dictation.queries['core.dictation.model.status.get'](
          {},
          contextOf(localCaller),
        ),
      ).resolves.toEqual(sampleDictationStatus);
      await expect(
        dictation.instructions['core.dictation.model.install'](
          { trigger: 'user' },
          contextOf(localCaller),
        ),
      ).resolves.toEqual(sampleDictationStatus);
      await expect(
        dictation.instructions['core.dictation.model.install.cancel'](
          {},
          contextOf(localCaller),
        ),
      ).resolves.toEqual(sampleDictationStatus);
      await expect(
        dictation.instructions['core.dictation.model.remove'](
          {},
          contextOf(localCaller),
        ),
      ).resolves.toEqual(sampleDictationStatus);

      await expect(
        voice.queries['core.voice.model.status.get'](
          {},
          contextOf(localCaller),
        ),
      ).resolves.toEqual(sampleVoiceStatus);
      await expect(
        voice.instructions['core.voice.model.install'](
          {},
          contextOf(localCaller),
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.voice.sourceUnavailable',
        },
      });
      await expect(
        voice.instructions['core.voice.model.install.cancel'](
          {},
          contextOf(localCaller),
        ),
      ).resolves.toEqual(sampleVoiceStatus);
      await expect(
        voice.instructions['core.voice.model.remove'](
          {},
          contextOf(localCaller),
        ),
      ).resolves.toEqual(sampleVoiceStatus);

      // CAN-9909: the paid voice's availability is the daemon's answer.
      await expect(
        voice.queries['core.voice.speech.availability.get'](
          {},
          contextOf(localCaller),
        ),
      ).resolves.toEqual({ available: true });

      expect(queryOps).toHaveLength(3);
      expect(instructionOps).toHaveLength(6);
    } finally {
      unregister();
    }
  });

  it('answers cloud speech availability only for the current sign-in the daemon holds (CAN-9909)', async () => {
    const queried: string[] = [];
    let identities: (string | undefined)[] = [];
    // The daemon's custody (credential and generation) as each read sees it.
    let fences: (string | undefined)[] = [];
    let refused = false;
    const client: DaemonSpeechModelsClient = {
      query: ((op: string) => {
        queried.push(op);
        return Promise.resolve({ available: true });
      }) as DaemonSpeechModelsClient['query'],
      instruction: () => Promise.reject(new Error('unexpected')),
      signal: new AbortController().signal,
      manifest: {
        has: (kind, name): boolean =>
          kind === 'operations' &&
          name === 'core.voice.speech.availability.get',
      },
    };
    const warmed: [string, boolean][] = [];
    let finishWarm = (): void => undefined;
    let warming = new Promise<void>((resolve) => {
      finishWarm = resolve;
    });
    const route = createDaemonSpeechModelsRoute({
      platform: 'darwin',
      reachable: () => true,
      session: () => Promise.resolve(client),
      unreachableReason: () => null,
      accountAdmission: {
        identity: () => Promise.resolve(identities.shift()),
        refused: () => refused,
        fence: () => Promise.resolve(fences.shift()),
      },
      warm: (identity, available) => {
        warmed.push([identity, available]);
        return warming;
      },
    });

    // Admitted before and after: the daemon's answer, which warms main's
    // session-start check before the reply, so Preview starts paid at once.
    identities = ['account-a', 'account-a'];
    fences = ['account-a@1', 'account-a@1'];
    let replied = false;
    const reply = route.speechAvailability().then((answer) => {
      replied = true;
      return answer;
    });
    await new Promise((settle) => setTimeout(settle, 0));
    expect(warmed).toEqual([['account-a', true]]);
    expect(replied).toBe(false);
    finishWarm();
    await expect(reply).resolves.toEqual({ available: true });
    warming = Promise.resolve();
    // Signed out (definite): unavailable without asking the daemon.
    identities = [undefined];
    refused = true;
    await expect(route.speechAvailability()).resolves.toEqual({
      available: false,
    });
    expect(queried).toHaveLength(1);
    // Provisioning still settling: retried, never a stale answer.
    identities = [undefined];
    refused = false;
    await expect(route.speechAvailability()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(queried).toHaveLength(1);
    // The sign-in changed while the daemon answered: the reply is dropped.
    identities = ['account-a', 'account-b'];
    fences = ['account-a@1', 'account-b@2'];
    await expect(route.speechAvailability()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    // Signed out and back in to the same account while it answered: the
    // daemon may have answered for the sign-in in between, so it is dropped.
    identities = ['account-a', 'account-a'];
    fences = ['account-a@1', 'account-a@3'];
    await expect(route.speechAvailability()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    // Admitted, but the daemon's custody holds another sign-in now (another
    // client signed in to it): never asked, retried until it settles.
    identities = ['account-a'];
    fences = [undefined];
    await expect(route.speechAvailability()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(queried).toHaveLength(3);
    // Signed out while it answered: unavailable.
    identities = ['account-a', undefined];
    fences = ['account-a@3'];
    refused = true;
    await expect(route.speechAvailability()).resolves.toEqual({
      available: false,
    });
    // No account authority at all: the daemon holds no sign-in.
    const unadmitted = createDaemonSpeechModelsRoute({
      platform: 'linux',
      reachable: () => true,
      session: () => Promise.resolve(client),
      unreachableReason: () => null,
    });
    await expect(unadmitted.speechAvailability()).resolves.toEqual({
      available: false,
    });
    expect(queried).toHaveLength(4);
    // Only an answer for the sign-in that held throughout warms main.
    expect(warmed).toEqual([['account-a', true]]);
  });

  it('keeps status revision strictly monotonic across a daemon session restart', async () => {
    const makeClient = (
      dictationRevision: number,
      voiceRevision: number,
    ): DaemonSpeechModelsClient => ({
      query: ((op: string) =>
        Promise.resolve(
          op === 'core.dictation.model.status.get'
            ? { ...sampleDictationStatus, revision: dictationRevision }
            : { ...sampleVoiceStatus, revision: voiceRevision },
        )) as DaemonSpeechModelsClient['query'],
      instruction: ((op: string) =>
        Promise.resolve(
          op.startsWith('core.dictation.')
            ? { ...sampleDictationStatus, revision: dictationRevision }
            : { ...sampleVoiceStatus, revision: voiceRevision },
        )) as DaemonSpeechModelsClient['instruction'],
      signal: new AbortController().signal,
      manifest: {
        has: (kind, name): boolean =>
          kind === 'operations' &&
          (name.startsWith('core.dictation.model.') ||
            name.startsWith('core.voice.model.')),
      },
    });

    let activeClient = makeClient(42, 7);
    const route = createDaemonSpeechModelsRoute({
      platform: 'darwin',
      reachable: () => true,
      session: () => Promise.resolve(activeClient),
      unreachableReason: () => null,
    });

    const beforeRestart = await route.dictationStatus();
    expect(beforeRestart.revision).toBe(42);
    const voiceBeforeRestart = await route.voiceStatus();
    expect(voiceBeforeRestart.revision).toBe(7);

    // Simulate a daemon restart where the new session's slot revisions start again at 0.
    activeClient = makeClient(0, 0);
    const afterRestart = await route.dictationStatus();
    expect(afterRestart.revision).toBe(43);
    const voiceAfterRestart = await route.voiceStatus();
    expect(voiceAfterRestart.revision).toBe(8);

    // Subsequent ticks on the restarted session keep increasing from the lifted offset.
    activeClient = {
      ...activeClient,
      query: ((op: string) =>
        Promise.resolve(
          op === 'core.dictation.model.status.get'
            ? { ...sampleDictationStatus, revision: 1 }
            : { ...sampleVoiceStatus, revision: 2 },
        )) as DaemonSpeechModelsClient['query'],
    };
    const nextTick = await route.dictationStatus();
    expect(nextTick.revision).toBeGreaterThan(afterRestart.revision);
  });

  it('refuses remote-device write callers before reaching core-daemon and fails closed when unreachable', async () => {
    const session = jest.fn<Promise<DaemonSpeechModelsClient>, []>();
    const unregister = registerDaemonSpeechModelsRoute(
      createDaemonSpeechModelsRoute({
        platform: 'linux',
        reachable: () => false,
        session,
        unreachableReason: () => 'host_unavailable',
      }),
    );
    try {
      const dictation = createCoreDictationAdapter();
      const voice = createCoreVoiceAdapter();

      const invocations: readonly (() => Promise<unknown>)[] = [
        async (): Promise<unknown> =>
          await dictation.instructions['core.dictation.model.install'](
            { trigger: 'user' },
            contextOf(remoteCaller),
          ),
        async (): Promise<unknown> =>
          await dictation.instructions['core.dictation.model.install.cancel'](
            {},
            contextOf(remoteCaller),
          ),
        async (): Promise<unknown> =>
          await dictation.instructions['core.dictation.model.remove'](
            {},
            contextOf(remoteCaller),
          ),
        async (): Promise<unknown> =>
          await voice.instructions['core.voice.model.install'](
            {},
            contextOf(remoteCaller),
          ),
        async (): Promise<unknown> =>
          await voice.instructions['core.voice.model.install.cancel'](
            {},
            contextOf(remoteCaller),
          ),
        async (): Promise<unknown> =>
          await voice.instructions['core.voice.model.remove'](
            {},
            contextOf(remoteCaller),
          ),
      ];
      for (const invoke of invocations) {
        await expect(invoke()).rejects.toMatchObject({
          payload: { kind: 'permission_denied' },
        });
      }
      expect(session).not.toHaveBeenCalled();

      // Local callers fail closed when daemon is unreachable (no in-process write fallback).
      await expect(
        dictation.queries['core.dictation.model.status.get'](
          {},
          contextOf(localCaller),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        dictation.instructions['core.dictation.model.install'](
          { trigger: 'user' },
          contextOf(localCaller),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        voice.queries['core.voice.model.status.get'](
          {},
          contextOf(localCaller),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        voice.instructions['core.voice.model.remove'](
          {},
          contextOf(localCaller),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      // CAN-9909: no in-process cloud check either.
      await expect(
        voice.queries['core.voice.speech.availability.get'](
          {},
          contextOf(localCaller),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(session).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  // CAN-9910 D2b: a stalled core-daemon answer does not hold the caller.
  it('answers an aborted voice model status, cancel or remove as cancelled while core-daemon stalls', async () => {
    const stalled = (): Promise<never> => new Promise<never>(() => undefined);
    const forwarded: string[] = [];
    const fakeClient: DaemonSpeechModelsClient = {
      query: (op: string) => {
        forwarded.push(op);
        return stalled();
      },
      instruction: (op: string) => {
        forwarded.push(op);
        return stalled();
      },
      signal: new AbortController().signal,
      manifest: { has: (): boolean => true },
    };
    const unregister = registerDaemonSpeechModelsRoute(
      createDaemonSpeechModelsRoute({
        platform: 'linux',
        reachable: () => true,
        session: () => Promise.resolve(fakeClient),
        unreachableReason: () => null,
      }),
    );
    try {
      const voice = createCoreVoiceAdapter();
      const calls: readonly ((signal: AbortSignal) => Promise<unknown>)[] = [
        async (signal): Promise<unknown> =>
          await voice.queries['core.voice.model.status.get'](
            {},
            { ...contextOf(localCaller), signal },
          ),
        async (signal): Promise<unknown> =>
          await voice.instructions['core.voice.model.install.cancel'](
            {},
            { ...contextOf(localCaller), signal },
          ),
        async (signal): Promise<unknown> =>
          await voice.instructions['core.voice.model.remove'](
            {},
            { ...contextOf(localCaller), signal },
          ),
      ];
      for (const call of calls) {
        const controller = new AbortController();
        const pending = call(controller.signal);
        await new Promise<void>((resolve) => setImmediate(resolve));
        controller.abort();
        await expect(pending).rejects.toMatchObject({
          payload: { kind: 'cancelled' },
        });
      }
      expect(forwarded).toEqual([
        'core.voice.model.status.get',
        'core.voice.model.install.cancel',
        'core.voice.model.remove',
      ]);
    } finally {
      unregister();
    }
  });

  it('proves Electron main refuses in-process writes for every voice/dictation preference key and gates dev model overrides', async () => {
    expect(isDaemonPreferencesWriter()).toBe(true);
    const expectedKeys = [
      'voiceDictationEnabled',
      'voiceReadAloudVoice',
      'voiceSpeakingSpeed',
      'voiceSpeechModel',
      'voiceCloudVoice',
      'voiceAgentModel',
      'voiceHandoffAsksFirst',
      'voiceMicrophoneDeviceId',
    ] as const;
    expect([...VOICE_DICTATION_PREFERENCE_KEYS]).toEqual(expectedKeys);

    for (const key of expectedKeys) {
      expect(() =>
        assertVoiceDictationPreferencesDaemonOwned({ [key]: true }, false),
      ).toThrow(/core-daemon|daemon/i);
      expect(() =>
        assertVoiceDictationPreferencesDaemonOwned({ [key]: true }, true),
      ).not.toThrow();
    }
    expect(() =>
      assertVoiceDictationPreferencesDaemonOwned(
        { cursorEnabled: true },
        false,
      ),
    ).not.toThrow();

    // Exercise the production updatePreferencesFileWithPrevious entry point directly
    // and assert the exact guard refusal (cannot match a generic daemon outage) with no write committed.
    const commitObserver = jest.fn();
    setVoiceDictationDaemonOwnershipOverrideForTests(false);
    try {
      await expect(
        updatePreferencesFileWithPrevious(
          () => ({ voiceDictationEnabled: true }),
          commitObserver,
        ),
      ).rejects.toThrow(
        'Preference "voiceDictationEnabled" is owned by core-daemon and cannot be written in process by Electron main.',
      );
      expect(commitObserver).not.toHaveBeenCalled();
    } finally {
      setVoiceDictationDaemonOwnershipOverrideForTests(null);
    }

    // Dev override applies to packaged development/internal SEA daemons, never stable/rc, and rejects UNC file URLs.
    expect(
      resolveSpeechModelBaseUrl({
        env: { CANOPY_DEV_SPEECH_MODEL_BASE_URL: 'file:///tmp/models' },
        envPrefixes: ['CANOPY'],
        isPackaged: true,
        flavor: 'development',
      }),
    ).toBe('file:///tmp/models');
    expect(
      resolveSpeechModelBaseUrl({
        env: { CANOPY_DEV_SPEECH_MODEL_BASE_URL: 'file:///tmp/models' },
        envPrefixes: ['CANOPY'],
        isPackaged: true,
        flavor: 'stable',
      }),
    ).toBe(RELEASE_SPEECH_MODEL_BASE_URL);
    expect(
      resolveSpeechModelBaseUrl({
        env: { CANOPY_DEV_SPEECH_MODEL_BASE_URL: 'file://evil.example/share' },
        envPrefixes: ['CANOPY'],
        isPackaged: false,
        flavor: 'development',
      }),
    ).toBe(RELEASE_SPEECH_MODEL_BASE_URL);
  });
});

describe('pipeline-definition reads served by core-daemon (CAN-9910 PR-1)', () => {
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'desktop-window',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
  };
  const context = (): never =>
    ({
      caller,
      signal: new AbortController().signal,
      metadata: {},
    }) as never;
  const summary = {
    definitionId: 'daemon-row',
    scope: {},
    source: 'user',
    owner: null,
    name: 'From the daemon',
    description: '',
    icon: '',
    enabled: true,
    readonly: false,
    format: 'yaml',
    revision: 1,
    checksum: null,
    triggerTypes: [],
    executionScopes: [],
    createdAt: null,
    updatedAt: null,
  } as const;

  /** A daemon route whose reads answer, and main handlers that must not read. */
  async function routed(route: Record<string, unknown> = {}): Promise<{
    adapter: DesktopPipelineDefinitionHandlers;
    daemon: Record<string, jest.Mock>;
    local: Record<string, jest.Mock>;
  }> {
    const { createRoutedCorePipelineDefinitionAdapter } =
      await import('../core-pipeline-definition-adapter');
    const daemon = {
      list: jest.fn(() =>
        Promise.resolve({
          items: [summary],
          nextCursor: null,
          unavailableSources: [],
        }),
      ),
      get: jest.fn(() =>
        Promise.resolve({
          definition: {
            ...summary,
            checksum: 'sha256:x',
            document: 'name: x',
            normalized: null,
            diagnostics: [],
          },
        }),
      ),
      validate: jest.fn(() =>
        Promise.resolve({ valid: true, normalized: null, diagnostics: [] }),
      ),
    };
    const refuse = (): Promise<never> =>
      Promise.reject(new Error('Main read the definitions in process.'));
    const local = {
      list: jest.fn(refuse),
      get: jest.fn(refuse),
      validate: jest.fn(refuse),
    };
    const adapter = createRoutedCorePipelineDefinitionAdapter({
      route: {
        serves: () => true,
        ...daemon,
        ...route,
      } as never,
      writeRoute: () => null,
      hiddenFromAgents: () => Promise.resolve(new Set()),
      local: {
        queries: {
          'core.pipeline.definition.list': local.list,
          'core.pipeline.definition.get': local.get,
          'core.pipeline.definition.validate': local.validate,
        },
        instructions: {},
      } as never,
    });
    return { adapter, daemon, local };
  }

  it('lists, reads and validates through the daemon, never main', async () => {
    const { adapter, daemon, local } = await routed();
    await expect(
      adapter.queries['core.pipeline.definition.list'](
        { scope: { workspaceId: 'w', worktreeId: 't' } },
        context(),
      ),
    ).resolves.toMatchObject({ items: [{ definitionId: 'daemon-row' }] });
    await expect(
      adapter.queries['core.pipeline.definition.get'](
        { definitionId: 'daemon-row', scope: {} },
        context(),
      ),
    ).resolves.toMatchObject({ definition: { definitionId: 'daemon-row' } });
    await expect(
      adapter.queries['core.pipeline.definition.validate'](
        { scope: {}, format: 'yaml', document: 'name: x', targetId: null },
        context(),
      ),
    ).resolves.toMatchObject({ valid: true });
    expect(daemon.list).toHaveBeenCalledWith(
      { scope: { workspaceId: 'w', worktreeId: 't' } },
      expect.anything(),
    );
    expect(daemon.get).toHaveBeenCalledTimes(1);
    expect(daemon.validate).toHaveBeenCalledTimes(1);
    expect(local.list).not.toHaveBeenCalled();
    expect(local.get).not.toHaveBeenCalled();
    expect(local.validate).not.toHaveBeenCalled();
  });

  it('fails closed with a named refusal when the daemon is unreachable or off', async () => {
    const { DAEMON_PIPELINE_DEFINITION_READS_UNAVAILABLE } =
      await import('../core-pipeline-definition-adapter');
    expect(DAEMON_PIPELINE_DEFINITION_READS_UNAVAILABLE).toBe(
      "The background service is unavailable, so workflows can't be read.",
    );
    const refused = {
      payload: {
        code: 'core.pipeline.sourceUnavailable',
        message: DAEMON_PIPELINE_DEFINITION_READS_UNAVAILABLE,
      },
    };
    const down = await routed({
      list: jest.fn(() => Promise.reject(new Error('connect ECONNREFUSED'))),
      get: jest.fn(() => Promise.reject(new Error('socket hang up'))),
    });
    await expect(
      down.adapter.queries['core.pipeline.definition.list']({}, context()),
    ).rejects.toMatchObject(refused);
    await expect(
      down.adapter.queries['core.pipeline.definition.get'](
        { definitionId: 'daemon-row' },
        context(),
      ),
    ).rejects.toMatchObject(refused);
    // No route on this host: refused before anything is sent.
    const off = await routed({ serves: () => false });
    await expect(
      off.adapter.queries['core.pipeline.definition.validate'](
        { scope: {}, format: 'yaml', document: 'name: x', targetId: null },
        context(),
      ),
    ).rejects.toMatchObject(refused);
    expect(off.daemon.validate).not.toHaveBeenCalled();
    expect(off.local.validate).not.toHaveBeenCalled();
    // The daemon's own typed refusal keeps its code.
    const missing = await routed({
      get: jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            code: 'core.pipeline.definitionNotFound',
            message: 'Workflow not found: gone',
            retry: { kind: 'never' },
          } as never),
        ),
      ),
    });
    await expect(
      missing.adapter.queries['core.pipeline.definition.get'](
        { definitionId: 'gone' },
        context(),
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.pipeline.definitionNotFound' },
    });
  });

  it("validate with the in-process worker target keeps the daemon's targetUnavailable (Q3)", async () => {
    const { adapter, local } = await routed({
      validate: jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'unavailable',
            code: 'core.pipeline.targetUnavailable',
            message: 'This host does not serve the selected execution target.',
            retry: { kind: 'never' },
          } as never),
        ),
      ),
    });
    await expect(
      adapter.queries['core.pipeline.definition.validate'](
        {
          scope: {},
          format: 'yaml',
          document: 'name: x',
          targetId: 'in_process_worker',
        },
        context(),
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.pipeline.targetUnavailable' },
    });
    expect(local.validate).not.toHaveBeenCalled();
  });

  it('an owner-scoped run read stays on main until the import slice (residual)', async () => {
    const { adapter, daemon, local } = await routed();
    local.get.mockImplementation(() =>
      Promise.resolve({ definition: { definitionId: 'owned' } }),
    );
    await adapter.queries['core.pipeline.definition.get'](
      { definitionId: 'owned', scope: {}, owner: 'personal' },
      context(),
    );
    expect(local.get).toHaveBeenCalledTimes(1);
    expect(daemon.get).not.toHaveBeenCalled();
  });

  it("what main's owner answers present reaches the read main has open", async () => {
    const { AsyncResource } = await import('node:async_hooks');
    const { presentOwnerReads, presentPipeline, withPipelinePresentation } =
      await import('../../pipelines/pipeline-definition-presentation');
    const info = { id: 'curated:one', name: 'One' } as never;
    // The daemon's owner request arrives outside the read's async context.
    const ownerAnswer = AsyncResource.bind(() =>
      presentOwnerReads(() => {
        presentPipeline('listed', 'curated', 'curated:one', {
          kind: 'info',
          info,
        });
        return Promise.resolve();
      }),
    );
    const presented = await withPipelinePresentation(async (presentation) => {
      await ownerAnswer();
      return presentation.pipeline('listed', 'curated', 'curated:one');
    });
    expect(presented).toEqual({ kind: 'info', info });
  });
});

describe('Cowork window settings saves decided only by core-daemon (CAN-9913 S1a)', () => {
  const projectId = 'cowork-parity';
  const operation = 'core.workspace.cowork.update';
  type Preset = StandaloneProjectPreset & { description?: string };
  const preset: Preset = {
    id: 'one',
    name: 'One',
    pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
  };
  const presets = (count: number): Preset[] =>
    Array.from({ length: count }, (_, i) => ({ ...preset, id: String(i) }));
  const urlPage = (length: number): { kind: 'url'; url: string } => ({
    kind: 'url' as const,
    url: 'https://example.org/dashboard?filters='.padEnd(length, 'a'),
  });
  const describedPreset: Preset = {
    ...preset,
    description: 'Existing preset detail',
  };
  const selections = (key: string, item: (i: number) => unknown): Preset => ({
    ...preset,
    pluginSelections: {
      ...preset.pluginSelections,
      [key]: Array.from({ length: 1001 }, (_, i) => item(i)),
    },
  });
  const manyCollections = selections('collectionIds', (i) => `c-${i}`);
  // The sixth gap the sweep found: every preset selection list, not only
  // collection ids, was capped at 1,000 on the wire and unbounded in main.
  const manySkills = selections('skillRefs', (i) => ({
    sourceId: 'source',
    skillName: `skill-${i}`,
  }));
  const wireParams =
    CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[operation].params;

  it('keeps the preset text App Advisor writes at the window boundary', async () => {
    const { appAdvisorActionSchema } =
      await import('../../app-advisor/definitions');
    const input = {
      type: 'standalone-chat.update_settings',
      projectId,
      presets: [describedPreset],
    };
    expect(appAdvisorActionSchema.parse(input)).toMatchObject(input);
  });

  it("caps preset lists at the IPC boundary's own walk limit, no lower", async () => {
    const { ARRAY_BOUNDS_MAX_NODES } =
      await import('@canopy/core-runtime/runtime/array-bounds');
    expect(CORE_WORKSPACE_COWORK_LIST_MAX_ITEMS).toBe(ARRAY_BOUNDS_MAX_NODES);
  });

  // Every fixture main's admission takes, the wire takes; every one it
  // refuses, the wire refuses. Shapes the wire took before still parse.
  const fixtures = [
    ['empty', {}],
    ['model and description', { defaultModel: 'model', description: 'hello' }],
    ['retention', { archiveRetentionDays: 0, autoArchiveDays: 36500 }],
    [
      'clear',
      { archiveRetentionDays: null, autoArchiveDays: null, startPage: null },
    ],
    ['bad retention', { autoArchiveDays: 0 }],
    [
      'starter prompts',
      {
        starterPrompts: Array.from({ length: 15 }, (_, i) => ({
          id: String(i),
          text: 'x'.repeat(2000),
        })),
      },
    ],
    [
      'duplicate prompts',
      {
        starterPrompts: [
          { id: 'a', text: 'hello' },
          { id: 'a', text: 'there' },
        ],
      },
    ],
    ['file', { startPage: { kind: 'file', path: 'docs/guide.html' } }],
    ['invalid file', { startPage: { kind: 'file', path: '../guide.html' } }],
    ['blank file name', { startPage: { kind: 'file', path: '   ' } }],
    ['long file path', { startPage: { kind: 'file', path: 'a'.repeat(4097) } }],
    [
      'uppercase URL',
      { startPage: { kind: 'url', url: 'HTTPS://example.org/' } },
    ],
    ['invalid protocol', { startPage: { kind: 'url', url: 'file:///etc/' } }],
    ['unparsable URL', { startPage: { kind: 'url', url: 'https://a b' } }],
    ['4096 character URL', { startPage: urlPage(4096) }],
    ['4097 character URL', { startPage: urlPage(4097) }],
    ['50 presets', { presets: presets(50), defaultPresetId: '0' }],
    ['51 presets', { presets: presets(51), defaultPresetId: '0' }],
    ['1001 collections', { presets: [manyCollections] }],
    ['1001 skills', { presets: [manySkills] }],
    ['preset description', { presets: [describedPreset] }],
    // Ruling 21:49 (b): the wire strips a preset key it does not carry.
    ['extra preset key', { presets: [{ ...describedPreset, color: 'red' }] }],
  ] as const;
  it.each(fixtures)(
    'admission and wire agree on %s',
    async (_label, settings) => {
      const { admitCoworkSettingsChange, CoworkWorkspaceRecordRefusedError } =
        await import('../../lib/cowork-workspace-records');
      let admitted = true;
      try {
        // Fixtures include shapes main must refuse.
        admitCoworkSettingsChange({ projectId, ...settings } as never);
      } catch (error) {
        if (!(error instanceof CoworkWorkspaceRecordRefusedError)) throw error;
        admitted = false;
      }
      const wire = wireParams.safeParse({
        workspaceId: projectId,
        settings,
        _meta: { idempotencyKey: 'parity' },
      });
      expect(wire.success).toBe(admitted);
    },
  );

  const windowCaller = localCaller(new FakeSender(11));
  const dispatcher = { instruction: jest.fn() };
  const commands = projectedWorkspaceGuardedCommands({
    caller: windowCaller,
    dispatcher: dispatcher as never,
  });
  // Parses what main sends with the daemon's own params schema.
  const instruction = jest.fn((_name: string, params: unknown) => {
    wireParams.parse(params);
    return Promise.resolve({ workspaceId: projectId });
  });
  const session = jest.fn(() =>
    Promise.resolve({
      instruction,
      signal: new AbortController().signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' && name === operation,
      },
    } as unknown as DaemonWorktreeSettingsClient),
  );
  let unregister: () => void;
  let previous: string | undefined;
  let root: string;
  let manifestPath: string;
  let closeStore: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    previous = process.env.CANOPY_DATA_DIR;
    root = mkdtempSync(join(tmpdir(), 's1app-'));
    const dir = join(root, 'workspaces', projectId);
    manifestPath = join(dir, 'workspace.json');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(root, 'workspaces', 'index.json'),
      JSON.stringify({
        version: 1,
        workspaces: [
          {
            id: projectId,
            name: 'Parity',
            type: 'cowork',
            color: '#7C3AED',
            collapsed: false,
            order: 0,
          },
        ],
      }),
    );
    writeFileSync(
      manifestPath,
      JSON.stringify({ version: 1, type: 'cowork', repos: [], cowork: {} }),
    );
    process.env.CANOPY_DATA_DIR = root;
    const { installRoutedW5GoldenStore } =
      await import('../../lib/__tests__/fixtures/w5-routed-golden-store');
    closeStore = await installRoutedW5GoldenStore();
    unregister = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'win32',
        session,
        unreachableReason: () => null,
        readWorktreeRevision: () => Promise.resolve(null),
      }),
    );
  });
  afterEach(async () => {
    unregister();
    await closeStore?.();
    if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
    jest.clearAllMocks();
  });
  const untouched = (): void =>
    expect(
      (JSON.parse(readFileSync(manifestPath, 'utf8')) as { cowork?: unknown })
        .cowork,
    ).toEqual({});

  // The five C2 saves: in process before, now each reaches the daemon whole
  // (daemon-w5.test.ts proves the daemon writes and reads them back).
  it.each([
    ['dashboard URL', { startPage: urlPage(4097) }],
    ['preset list', { presets: presets(51) }],
    ['preset with 1001 collections', { presets: [manyCollections] }],
    ['preset with a description', { presets: [describedPreset] }],
    ['blank file name', { startPage: { kind: 'file', path: '   ' } }],
  ] as const)(
    'sends a window save of a %s to the daemon',
    async (_label, settings) => {
      await expect(
        commands.updateCoworkSettings({ projectId, ...settings } as never),
      ).resolves.toEqual({ workspaceId: projectId });
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(instruction.mock.calls[0]?.[1]).toMatchObject({
        workspaceId: projectId,
        settings,
      });
      expect(dispatcher.instruction).not.toHaveBeenCalled();
      untouched();
    },
  );

  it('strips a preset key the wire does not carry and sends the rest whole', async () => {
    await expect(
      commands.updateCoworkSettings({
        projectId,
        presets: [{ ...describedPreset, color: 'red' } as Preset],
      }),
    ).resolves.toEqual({ workspaceId: projectId });
    expect(instruction).toHaveBeenCalledTimes(1);
    // Whole-object equality on settings: the stripped key is absent.
    expect(instruction.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ settings: { presets: [describedPreset] } }),
    );
    expect(dispatcher.instruction).not.toHaveBeenCalled();
    untouched();
  });

  const key = 'original-cowork-key';
  const request = { projectId, description: 'After', idempotencyKey: key };
  const unavailable = {
    payload: {
      kind: 'unavailable',
      details: { idempotencyKey: key },
      retry: { kind: 'same_idempotency_key' },
    },
  };

  it("retries a lost reply on the daemon with the window's original key", async () => {
    instruction.mockRejectedValueOnce(new Error('lost reply'));
    await expect(commands.updateCoworkSettings(request)).rejects.toMatchObject(
      unavailable,
    );
    await expect(commands.updateCoworkSettings(request)).resolves.toEqual({
      workspaceId: projectId,
    });
    expect(instruction).toHaveBeenCalledTimes(2);
    for (const n of [1, 2])
      expect(instruction).toHaveBeenNthCalledWith(
        n,
        operation,
        {
          workspaceId: projectId,
          settings: { description: 'After' },
          _meta: { idempotencyKey: key },
        },
        expect.objectContaining({ metadata: { idempotencyKey: key } }),
      );
    expect(dispatcher.instruction).not.toHaveBeenCalled();
    untouched();
  });

  it('resends an unkeyed save whose reply was lost with its first key', async () => {
    instruction.mockRejectedValueOnce(new Error('lost reply'));
    const lost = await commands
      .updateCoworkSettings({ projectId, description: 'After' })
      .catch((error: unknown) => error);
    expect(lost).toMatchObject({ payload: { kind: 'unavailable' } });
    await commands.updateCoworkSettings({ projectId, description: 'After' });
    const keys = instruction.mock.calls.map(
      (call) =>
        (call as unknown[])[2] as { metadata: { idempotencyKey: string } },
    );
    expect(keys[1]?.metadata.idempotencyKey).toBe(
      keys[0]?.metadata.idempotencyKey,
    );
  });

  // An outage before the send or a lost reply keeps its key and code-free
  // payload, and presents as the outage, never a defect (CAN-9913).
  describe('through chat-project:update', () => {
    let chatProjects: typeof ChatProjects;
    beforeAll(async () => {
      chatProjects = await import('../../ipc/chat-projects');
    }, 60_000);

    /** The registered chat-project:update handler for `caller`. */
    async function chatProjectUpdate(
      caller: CanopyCallerDescriptor,
    ): Promise<(event: unknown, request: unknown) => Promise<unknown>> {
      const electron = await import('electron');
      const handlers = new Map<
        string,
        (event: unknown, request: unknown) => Promise<unknown>
      >();
      const handle = jest
        .spyOn(electron.ipcMain, 'handle')
        .mockImplementation(((
          channel: string,
          handler: (event: unknown, request: unknown) => Promise<unknown>,
        ) => {
          handlers.set(channel, handler);
        }) as never);
      const mockedRegister = jest.mocked(registerIpcHandler);
      const previousImpl = mockedRegister.getMockImplementation();
      mockedRegister.mockImplementation(
        jest.requireActual<{ registerIpcHandler: typeof registerIpcHandler }>(
          '../../ipc/register',
        ).registerIpcHandler,
      );
      try {
        chatProjects.registerChatProjectHandlers({
          dispatcher: dispatcher as never,
          resolveCaller: () => caller,
        });
      } finally {
        if (previousImpl) mockedRegister.mockImplementation(previousImpl);
        else mockedRegister.mockReset();
        handle.mockRestore();
      }
      const handler = handlers.get(IPC_CHANNELS.chatProjectUpdate);
      if (!handler) throw new Error('chat-project:update handler missing');
      return handler;
    }

    function decodedRejection(
      rejection: unknown,
    ): ReturnType<typeof decodeIpcAppError> {
      if (!(rejection instanceof Error))
        throw new Error('Expected a rejection');
      return decodeIpcAppError(
        formatIpcLegacyError(
          IPC_CHANNELS.chatProjectUpdate,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
    }

    // CAN-10263: a Cowork save's explicit default plugins reach only the
    // daemon, from a window or a bridge, with the default plugins rules.
    it.each(['window', 'bridge'] as const)(
      "sends a %s's explicit default plugins only to the daemon, with the plugin defaults outage rules",
      async (client) => {
        const caller =
          client === 'window'
            ? windowCaller
            : bridgeCaller(new FakeSender(12), 'controller');
        const plugins = { collectionIds: [], skillRefs: [], pluginRefs: [] };
        const pluginsInstruction = jest.fn((name: string, params: unknown) => {
          CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
            'core.workspace.plugins.update'
          ].params.parse(params);
          expect(name).toBe('core.workspace.plugins.update');
          return Promise.resolve({ workspaceId: projectId, written: true });
        });
        const route = (options: {
          reachable?: boolean;
          busy?: boolean;
        }): void => {
          unregister();
          unregister = registerDaemonWorktreeSettingsRoute(
            createDaemonWorktreeSettingsRoute({
              platform: 'win32',
              reachable: () => options.reachable !== false,
              session: () =>
                options.busy
                  ? Promise.reject(new Error('busy'))
                  : Promise.resolve({
                      instruction: pluginsInstruction,
                      signal: new AbortController().signal,
                      manifest: {
                        has: (kind: string, name: string): boolean =>
                          kind === 'operations' &&
                          name === 'core.workspace.plugins.update',
                      },
                    } as unknown as DaemonWorktreeSettingsClient),
              refused: (error) =>
                error instanceof Error && error.message === 'busy',
              unreachableReason: () => null,
              readWorktreeRevision: () => Promise.resolve(null),
            }),
          );
        };
        const handler = await chatProjectUpdate(caller);
        const save = { projectId, defaultPluginSelections: plugins };
        const sender = {
          sender: { id: 12, isDestroyed: (): boolean => false },
        };
        const before = readFileSync(manifestPath, 'utf8');
        const prepare = jest.spyOn(
          WorkspacePersistence,
          'prepareDaemonPluginDefaultsSave',
        );

        try {
          route({ reachable: false });
          const outage = await handler(sender, save).catch((e: unknown) => e);
          expect(decodedRejection(outage)?.appError).toMatchObject({
            code: 'external.background_service_unavailable',
          });
          route({ busy: true });
          const busy = await handler(sender, save).catch((e: unknown) => e);
          expect(decodedRejection(busy)?.appError).toMatchObject({
            code: 'external.service_unavailable',
          });
          expect(pluginsInstruction).not.toHaveBeenCalled();

          route({});
          pluginsInstruction.mockRejectedValueOnce(new Error('lost reply'));
          const lost = await handler(sender, save).catch((e: unknown) => e);
          expect(decodedRejection(lost)?.appError).toMatchObject({
            code: 'external.state_changed',
          });
          await handler(sender, save);
          expect(pluginsInstruction).toHaveBeenCalledTimes(2);
          const keys = pluginsInstruction.mock.calls.map(
            (call) =>
              (call as unknown[])[2] as {
                metadata: { idempotencyKey: string };
              },
          );
          // Main holds no key: the resend is a new decision, with its own
          // preimage, so a seen key's receipt is never replayed.
          expect(keys[1]?.metadata.idempotencyKey).not.toBe(
            keys[0]?.metadata.idempotencyKey,
          );
          expect(prepare).toHaveBeenCalledTimes(2);
          expect(dispatcher.instruction).not.toHaveBeenCalled();
          expect(instruction).not.toHaveBeenCalled();
          // The fake daemon wrote nothing, and nothing was written in process.
          expect(readFileSync(manifestPath, 'utf8')).toBe(before);
        } finally {
          prepare.mockRestore();
        }
      },
    );

    // CAN-10263: the settings part's daemon rewrites the manifest after main
    // read it; the plugins part hashes the bytes on disk, not main's earlier
    // read, so the daemon's preimage check takes it.
    it("hashes the plugins part's preimage from the bytes the settings part's daemon wrote", async () => {
      const { createHash } = await import('node:crypto');
      const sha = (raw: string): string =>
        createHash('sha256').update(raw).digest('hex');
      const order: string[] = [];
      const preimages: boolean[] = [];
      const daemon = jest.fn(
        (
          name: string,
          _params: unknown,
          call: { metadata: { pluginDefaultsPreimage?: string } },
        ) => {
          order.push(name);
          const raw = readFileSync(manifestPath, 'utf8');
          if (name === 'core.workspace.plugins.update') {
            preimages.push(call.metadata.pluginDefaultsPreimage === sha(raw));
            return Promise.resolve({ workspaceId: projectId, written: true });
          }
          const document = JSON.parse(raw) as { cowork: object };
          writeFileSync(
            manifestPath,
            JSON.stringify({
              ...document,
              cowork: { ...document.cowork, description: 'Daemon wrote' },
            }),
          );
          return Promise.resolve({ workspaceId: projectId });
        },
      );
      unregister();
      unregister = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'win32',
          session: () =>
            Promise.resolve({
              instruction: daemon,
              signal: new AbortController().signal,
              manifest: {
                has: (kind: string, name: string): boolean =>
                  kind === 'operations' &&
                  (name === operation ||
                    name === 'core.workspace.plugins.update'),
              },
            } as unknown as DaemonWorktreeSettingsClient),
          unreachableReason: () => null,
          readWorktreeRevision: () => Promise.resolve(null),
        }),
      );
      // Main reads the manifest first, as a window does before its save.
      await readWorkspaceConfig(projectId);
      const handler = await chatProjectUpdate(windowCaller);
      await handler(
        { sender: { id: 11, isDestroyed: (): boolean => false } },
        {
          projectId,
          description: 'Daemon wrote',
          defaultPluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          },
        },
      );
      expect(order).toEqual([operation, 'core.workspace.plugins.update']);
      expect(preimages).toEqual([true]);
      expect(dispatcher.instruction).not.toHaveBeenCalled();
    });

    it.each(['latched', 'connection_lost', 'lost reply'] as const)(
      'presents a %s Cowork save as external.background_service_unavailable',
      async (outage) => {
        if (outage === 'lost reply')
          instruction.mockRejectedValueOnce(new Error('lost reply'));
        else {
          unregister();
          unregister = registerDaemonWorktreeSettingsRoute(
            createDaemonWorktreeSettingsRoute({
              platform: 'win32',
              reachable: () => outage !== 'latched',
              session: () => Promise.reject(new Error(`daemon ${outage}`)),
              unreachableReason: () => 'connection_lost',
              readWorktreeRevision: () => Promise.resolve(null),
            }),
          );
        }
        const handler = await chatProjectUpdate(windowCaller);
        const save = { projectId, description: `After ${outage}` };
        const rejection = await handler(
          { sender: { id: 11, isDestroyed: (): boolean => false } },
          save,
        ).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(rejection).toBeInstanceOf(Error);
        if (!(rejection instanceof Error)) return;
        const decoded = decodeIpcAppError(
          formatIpcLegacyError(
            IPC_CHANNELS.chatProjectUpdate,
            `${rejection.name}: ${rejection.message}`,
          ),
        );
        expect(decoded?.appError).toMatchObject({
          code: 'external.background_service_unavailable',
        });
        expect(decoded?.operationFailure).toEqual({
          status: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        });
        expect(dispatcher.instruction).not.toHaveBeenCalled();
        untouched();
        // The held key settles on the healthy daemon's resend.
        if (outage !== 'lost reply') {
          unregister();
          unregister = registerDaemonWorktreeSettingsRoute(
            createDaemonWorktreeSettingsRoute({
              platform: 'win32',
              session,
              unreachableReason: () => null,
              readWorktreeRevision: () => Promise.resolve(null),
            }),
          );
        }
        await handler(
          { sender: { id: 11, isDestroyed: (): boolean => false } },
          save,
        );
        const keys = instruction.mock.calls.map(
          (call) =>
            (call as unknown[])[2] as { metadata: { idempotencyKey: string } },
        );
        expect(keys).toHaveLength(outage === 'lost reply' ? 2 : 1);
        if (outage === 'lost reply')
          expect(keys[1]?.metadata.idempotencyKey).toBe(
            keys[0]?.metadata.idempotencyKey,
          );
      },
    );
  });

  it('refuses a window save as unavailable when the route is unregistered', async () => {
    unregister();
    await expect(commands.updateCoworkSettings(request)).rejects.toMatchObject(
      unavailable,
    );
    expect(session).not.toHaveBeenCalled();
    expect(dispatcher.instruction).not.toHaveBeenCalled();
    untouched();
  });

  it.each(['shared-container-viewer', 'plan-explore-chat', 'code-review-chat'])(
    'refuses read-only or reserved %s before either decision path',
    async (id) => {
      await expect(
        commands.updateCoworkSettings({ projectId: id }),
      ).rejects.toMatchObject({
        name: 'CoworkWorkspaceRecordRefusedError',
        reason: 'invalid-request',
      });
      expect(session).not.toHaveBeenCalled();
      expect(dispatcher.instruction).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a malformed revision', { ...request, expectedRevision: -1 }],
    [
      'a non-string preset name',
      { projectId, presets: [{ ...preset, name: 7 }] },
    ],
    [
      'a non-string preset description',
      { projectId, presets: [{ ...preset, description: ['x'] }] },
    ],
  ])(
    'refuses %s as invalid-request, sending and writing nothing',
    async (_label, save) => {
      await expect(
        commands.updateCoworkSettings(save as never),
      ).rejects.toMatchObject({
        name: 'CoworkWorkspaceRecordRefusedError',
        reason: 'invalid-request',
      });
      expect(instruction).not.toHaveBeenCalled();
      expect(dispatcher.instruction).not.toHaveBeenCalled();
      untouched();
    },
  );

  it('keeps the chat-project:update bridge grant, projection and dispatcher key', async () => {
    const bridge = bridgeCaller(new FakeSender(12), 'controller');
    const remoteDispatch = jest.fn(() => {
      const projection = takeWorkspaceMetadataProjection(operation);
      if (!projection) throw new Error('Missing Cowork projection');
      projection.outcome = { value: { workspaceId: projectId } };
      return Promise.resolve();
    });
    const remote = projectedWorkspaceGuardedCommands({
      caller: bridge,
      dispatcher: { instruction: remoteDispatch } as never,
    });
    await expect(
      remote.updateCoworkSettings({ projectId, description: 'After' }),
    ).resolves.toEqual({ workspaceId: projectId });
    expect(remoteDispatch).toHaveBeenCalledWith(
      operation,
      {
        workspaceId: projectId,
        settings: { description: 'After' },
        _meta: { idempotencyKey: expect.any(String) as string },
      },
      {
        caller: { ...bridge, grants: ['core.workspace.write'] },
        metadata: { idempotencyKey: expect.any(String) as string },
      },
    );
    expect(session).not.toHaveBeenCalled();
    // CAN-10263: its explicit default plugins skip the dispatcher; a daemon
    // without the operation refuses them with nothing written in process.
    const before = readFileSync(manifestPath, 'utf8');
    const unserved = await remote
      .admitCoworkDefaultPlugins({
        workspaceId: projectId,
        defaultPluginSelections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
        },
      })()
      .catch((error: unknown) => error);
    expect(unserved).toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        code: 'core.workspace.metadata.daemonUnserved',
      },
    });
    expect(remoteDispatch).toHaveBeenCalledTimes(1);
    expect(instruction).not.toHaveBeenCalled();
    expect(readFileSync(manifestPath, 'utf8')).toBe(before);
  });
});

describe("a window's default plugins and Cowork saves with legacy account refs (CAN-10590)", () => {
  /*
   * A daemon advertising the operation's account refs revision resolves
   * legacy `account:` refs from its own list, for the account the save
   * started signed in as, so main sends them raw; an older daemon gets
   * main's canonical selections. An account switch while the daemon session
   * is set up never moves the save to the new account: a daemon on it
   * refuses the named account's list and keeps the refs as sent.
   */
  const PLUGINS = 'core.workspace.plugins.update';
  const COWORK = 'core.workspace.cowork.update';
  const legacyRef = { serverId: 'account:conn-1', configId: 'default' };
  const deletedRef = { serverId: 'account:deleted', configId: 'default' };
  const linear = { serverId: 'linear', configId: 'default' };
  const plugins = (
    mcpServerRefs: { serverId: string; configId: string }[],
  ): ChatTabPluginSelections => ({
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs,
  });
  const legacy = plugins([legacyRef]);
  const mapped = plugins([linear]);
  // Built per request, as each IPC handler builds them.
  const commands = (): ReturnType<typeof projectedWorkspaceGuardedCommands> =>
    projectedWorkspaceGuardedCommands({
      caller: localCaller(new FakeSender(13)),
      dispatcher: { instruction: jest.fn() } as never,
    });
  type Sent = [
    string,
    {
      workspaceId: string;
      change?: unknown;
      settings?: unknown;
      _meta?: { idempotencyKey: string };
    },
    { metadata: Record<string, unknown> },
  ];
  const instruction = jest.fn((...[name, params]: Sent) => {
    CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
      name === PLUGINS ? PLUGINS : COWORK
    ].params.parse(params);
    return Promise.resolve(
      name === PLUGINS
        ? { workspaceId: params.workspaceId, written: true }
        : { workspaceId: params.workspaceId },
    );
  });
  const sent = (call: number): Sent => {
    const at = instruction.mock.calls[call];
    if (!at) throw new Error(`no send ${call}`);
    return at;
  };
  const normalize = jest.fn((): Promise<void> => Promise.resolve());
  let revisions = new Map<string, number>();
  let signedIn: string | null = 'account-a';
  // The account switched to while the daemon session is set up, if any.
  let switchesTo: string | null = 'account-b';
  // Main's list at its boundary: the account's connection maps its ref; a
  // deleted one has no row, so its ref is dropped.
  const conn1 = {
    id: 'conn-1',
    serverKey: linear.serverId,
    configId: linear.configId,
    displayName: 'Linear',
    status: 'CONNECTED' as const,
    routeId: 'route-1',
    enabledTools: null,
    kind: 'CURATED' as const,
  };
  let root = '';
  let previous: string | undefined;
  let closeStore: (() => Promise<void>) | undefined;
  let unregister: () => void = () => undefined;
  let spies: jest.SpyInstance[] = [];

  beforeEach(async () => {
    previous = process.env.CANOPY_DATA_DIR;
    root = mkdtempSync(join(tmpdir(), 'legacy-refs-'));
    const manifests = {
      'legacy-multi': { type: 'multi-repo', defaultPluginSelections: mapped },
      'legacy-cowork': { type: 'cowork', cowork: {} },
    };
    for (const [id, manifest] of Object.entries(manifests)) {
      mkdirSync(join(root, 'workspaces', id), { recursive: true });
      writeFileSync(
        join(root, 'workspaces', id, 'workspace.json'),
        JSON.stringify({ version: 1, repos: [], ...manifest }),
      );
    }
    writeFileSync(
      join(root, 'workspaces', 'index.json'),
      JSON.stringify({
        version: 1,
        workspaces: Object.entries(manifests).map(([id, { type }], order) => ({
          id,
          name: id,
          type,
          color: '#7C3AED',
          collapsed: false,
          order,
        })),
      }),
    );
    process.env.CANOPY_DATA_DIR = root;
    const { installRoutedW5GoldenStore } =
      await import('../../lib/__tests__/fixtures/w5-routed-golden-store');
    closeStore = await installRoutedW5GoldenStore();
    signedIn = 'account-a';
    switchesTo = 'account-b';
    spies = [
      jest
        .spyOn(CanopyCloudAccountStore, 'peekCanopyCloudAccountId')
        .mockImplementation(() => signedIn),
      jest
        .spyOn(HostedFeatures, 'accountMcpConnectionsAvailable')
        .mockReturnValue(true),
      jest
        .spyOn(DaemonMcpAccountRoute, 'isDaemonMcpAccountReadRouteSelected')
        .mockReturnValue(true),
      jest
        .spyOn(AccountMcpMainRoute, 'listAccountMcpConnectionsOnMain')
        .mockResolvedValue([conn1]),
    ];
    WorkspacePersistence.setBeforeProjectPluginDefaultsChangeHandler(normalize);
    unregister = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'win32',
        session: () => {
          if (switchesTo !== null) signedIn = switchesTo;
          return Promise.resolve({
            instruction,
            signal: new AbortController().signal,
            manifest: {
              has: (kind: string, name: string): boolean =>
                kind === 'operations' && (name === PLUGINS || name === COWORK),
              schemaRevisions: revisions,
            },
          } as unknown as DaemonWorktreeSettingsClient);
        },
        unreachableReason: () => null,
        readWorktreeRevision: () => Promise.resolve(null),
      }),
    );
  });
  afterEach(async () => {
    unregister();
    for (const spy of spies) spy.mockRestore();
    WorkspacePersistence.setBeforeProjectPluginDefaultsChangeHandler(undefined);
    await closeStore?.();
    if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
    jest.clearAllMocks();
  });

  const saveDefaults = (
    defaultPluginSelections: ChatTabPluginSelections,
  ): ReturnType<ReturnType<typeof commands>['updatePlugins']> =>
    commands().updatePlugins({
      workspaceId: 'legacy-multi',
      source: 'workspace_settings',
      change: { kind: 'setDefaults', defaultPluginSelections },
    });

  it('sends a settings save raw with the account it started under to a resolving daemon, canonical to an older one, and a resend keeps its first payload across either skew', async () => {
    for (const [first, second] of [
      [3, 2],
      [2, 3],
    ] as const) {
      instruction.mockClear();
      normalize.mockClear();
      revisions = new Map([[PLUGINS, first]]);
      signedIn = 'account-a';
      // An older daemon's canonical selections are main's for the same
      // account; a switch there keeps the refs (tested below).
      switchesTo = first === 3 ? 'account-b' : null;
      instruction.mockRejectedValueOnce(new Error('lost reply'));
      await expect(saveDefaults(legacy)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      revisions = new Map([[PLUGINS, second]]);
      signedIn = 'account-a';
      await expect(saveDefaults(legacy)).resolves.toMatchObject({
        written: true,
      });
      // One payload and preimage per key, whichever daemon answers.
      expect(sent(1)).toEqual(sent(0));
      const [, params, options] = sent(0);
      if (first === 3) {
        expect(params.change).toMatchObject({
          kind: 'setDefaults',
          defaultPluginSelections: { mcpServerRefs: [legacyRef] },
        });
        expect(options.metadata.expectedCloudAccountId).toBe('account-a');
        // Raw legacy refs always normalize the chats.
        expect(normalize).toHaveBeenCalledTimes(1);
      } else {
        expect(params.change).toMatchObject({
          kind: 'setDefaults',
          defaultPluginSelections: { mcpServerRefs: [linear] },
        });
        expect(options.metadata).not.toHaveProperty('expectedCloudAccountId');
        // Main's canonical defaults are the stored ones: no chat changes.
        expect(normalize).not.toHaveBeenCalled();
      }
    }
  });

  it("never replays one account's lost settings save for another: an unkeyed resend after an account switch is its own save, a keyed one keeps its key and payload", async () => {
    revisions = new Map([[PLUGINS, 3]]);
    const callerKey = '0b6f3c2e-8d4a-4f1b-9c7e-5a2d1e3f4b6c';
    for (const idempotencyKey of [undefined, callerKey]) {
      instruction.mockClear();
      const save = (
        account: string,
      ): ReturnType<ReturnType<typeof commands>['updatePlugins']> => {
        signedIn = account;
        return commands().updatePlugins({
          workspaceId: 'legacy-multi',
          source: 'workspace_settings',
          ...(idempotencyKey !== undefined && { idempotencyKey }),
          change: { kind: 'setDefaults', defaultPluginSelections: legacy },
        });
      };
      instruction.mockRejectedValueOnce(new Error('lost reply'));
      await expect(save('account-a')).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      await expect(save('account-b')).resolves.toMatchObject({
        written: true,
      });
      const key = (call: number): string | undefined =>
        sent(call)[1]._meta?.idempotencyKey;
      if (idempotencyKey === undefined) {
        expect(key(1)).not.toBe(key(0));
        expect(sent(0)[2].metadata.expectedCloudAccountId).toBe('account-a');
        expect(sent(1)[2].metadata.expectedCloudAccountId).toBe('account-b');
        // Account A's own resend still replays its first attempt.
        await expect(save('account-a')).resolves.toMatchObject({
          written: true,
        });
        expect(sent(2)).toEqual(sent(0));
      } else {
        expect(key(0)).toBe(callerKey);
        expect(sent(1)).toEqual(sent(0));
      }
    }
  });

  it('prepares one payload for overlapping settings saves that share a retry key, and prepares again after that preparation fails', async () => {
    revisions = new Map([[PLUGINS, 3]]);
    // Only the first read finds the daemon's list serving the account, so a
    // second preparation would send another payload under the same key.
    let reads = 0;
    jest
      .mocked(DaemonMcpAccountRoute.isDaemonMcpAccountReadRouteSelected)
      .mockImplementation(() => ++reads === 1);
    // Both requests arrive before either's daemon session is set up.
    const overlapping = [commands(), commands()];
    await expect(
      Promise.all(
        overlapping.map((request) =>
          request.updatePlugins({
            workspaceId: 'legacy-multi',
            source: 'workspace_settings',
            change: { kind: 'setDefaults', defaultPluginSelections: legacy },
          }),
        ),
      ),
    ).resolves.toEqual([
      expect.objectContaining({ written: true }),
      expect.objectContaining({ written: true }),
    ]);
    expect(instruction).toHaveBeenCalledTimes(2);
    expect(sent(1)).toEqual(sent(0));
    expect(sent(0)[2].metadata.expectedCloudAccountId).toBe('account-a');
    expect(normalize).toHaveBeenCalledTimes(1);

    // A failed preparation sent nothing, so the key's held attempt must not
    // keep replaying the failure: the caller's retry prepares again.
    instruction.mockClear();
    const callerKey = '1b6f3c2e-8d4a-4f1b-9c7e-5a2d1e3f4b6c';
    const transient = new CanopyOperationError({
      kind: 'unavailable',
      message: 'Manifest read failed.',
      retry: { kind: 'same_idempotency_key' },
    });
    const prepare = WorkspacePersistence.prepareDaemonPluginDefaultsSave;
    const preparations = jest
      .spyOn(WorkspacePersistence, 'prepareDaemonPluginDefaultsSave')
      .mockImplementationOnce(() => Promise.reject(transient))
      .mockImplementation((...args) => prepare(...args));
    spies.push(preparations);
    const keyed = (): ReturnType<
      ReturnType<typeof commands>['updatePlugins']
    > =>
      commands().updatePlugins({
        workspaceId: 'legacy-multi',
        source: 'workspace_settings',
        idempotencyKey: callerKey,
        change: { kind: 'setDefaults', defaultPluginSelections: legacy },
      });
    await expect(Promise.allSettled([keyed(), keyed()])).resolves.toEqual([
      { status: 'rejected', reason: transient },
      { status: 'rejected', reason: transient },
    ]);
    expect(preparations).toHaveBeenCalledTimes(1);
    expect(instruction).not.toHaveBeenCalled();
    await expect(keyed()).resolves.toMatchObject({ written: true });
    expect(preparations).toHaveBeenCalledTimes(2);
    expect(sent(0)[1]._meta?.idempotencyKey).toBe(callerKey);
  });

  it("sends a resolving daemon main's own selections without an account when main reads the list in process, and the refs unchanged when the build has no account connections", async () => {
    revisions = new Map([[PLUGINS, 3]]);
    switchesTo = null;
    for (const [gate, refs] of [
      [DaemonMcpAccountRoute.isDaemonMcpAccountReadRouteSelected, [linear]],
      [HostedFeatures.accountMcpConnectionsAvailable, [legacyRef]],
    ] as const) {
      instruction.mockClear();
      normalize.mockClear();
      jest.mocked(gate).mockReturnValue(false);
      await expect(saveDefaults(legacy)).resolves.toMatchObject({
        written: true,
      });
      jest.mocked(gate).mockReturnValue(true);
      const [, params, options] = sent(0);
      expect(params.change).toMatchObject({
        defaultPluginSelections: { mcpServerRefs: refs },
      });
      expect(options.metadata).not.toHaveProperty('expectedCloudAccountId');
      // Main's mapped defaults are the stored ones; kept legacy refs aren't.
      expect(normalize).toHaveBeenCalledTimes(refs[0] === linear ? 0 : 1);
    }
  });

  it("never waits for main's account list when the daemon resolves the refs, on a settings save, its resend or a Cowork save's default plugins; an older daemon still gets main's canonical selections", async () => {
    revisions = new Map([
      [PLUGINS, 3],
      [COWORK, 4],
    ]);
    const mainList = jest.mocked(
      AccountMcpMainRoute.listAccountMcpConnectionsOnMain,
    );
    instruction.mockRejectedValueOnce(new Error('lost reply'));
    await expect(saveDefaults(legacy)).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    signedIn = 'account-a';
    await expect(saveDefaults(legacy)).resolves.toMatchObject({
      written: true,
    });
    signedIn = 'account-a';
    const request = commands();
    await request.updateCoworkSettings({
      projectId: 'legacy-cowork',
      presets: [{ id: 'p1', name: 'One', pluginSelections: legacy }],
    });
    await request.admitCoworkDefaultPlugins({
      workspaceId: 'legacy-cowork',
      defaultPluginSelections: legacy,
    })();
    expect(instruction.mock.calls.map(([name]) => name)).toEqual([
      PLUGINS,
      PLUGINS,
      COWORK,
      PLUGINS,
    ]);
    expect(sent(1)).toEqual(sent(0));
    for (const call of [0, 3])
      expect(sent(call)[1].change).toMatchObject({
        defaultPluginSelections: { mcpServerRefs: [legacyRef] },
      });
    expect(
      instruction.mock.calls.map(
        ([, , options]) => options.metadata.expectedCloudAccountId,
      ),
    ).toEqual(['account-a', 'account-a', 'account-a', 'account-a']);
    expect(mainList).not.toHaveBeenCalled();

    instruction.mockClear();
    revisions = new Map([
      [PLUGINS, 2],
      [COWORK, 3],
    ]);
    signedIn = 'account-a';
    switchesTo = null;
    await expect(saveDefaults(legacy)).resolves.toMatchObject({
      written: true,
    });
    await commands().admitCoworkDefaultPlugins({
      workspaceId: 'legacy-cowork',
      defaultPluginSelections: legacy,
    })();
    for (const call of [0, 1]) {
      expect(sent(call)[1].change).toMatchObject({
        defaultPluginSelections: { mcpServerRefs: [linear] },
      });
      expect(sent(call)[2].metadata).not.toHaveProperty(
        'expectedCloudAccountId',
      );
    }
    expect(mainList).toHaveBeenCalledTimes(2);
  });

  it("never replays one account's lost Cowork save for another: an unkeyed resend of legacy presets after an account switch is its own save, a keyed one keeps its key and payload", async () => {
    revisions = new Map([[COWORK, 4]]);
    const callerKey = '2b6f3c2e-8d4a-4f1b-9c7e-5a2d1e3f4b6c';
    for (const [idempotencyKey, selections] of [
      [undefined, legacy],
      [callerKey, legacy],
      // Without legacy refs the account decides nothing: a replay.
      [undefined, mapped],
    ] as const) {
      instruction.mockClear();
      const save = (
        account: string,
      ): ReturnType<ReturnType<typeof commands>['updateCoworkSettings']> => {
        signedIn = account;
        return commands().updateCoworkSettings({
          projectId: 'legacy-cowork',
          ...(idempotencyKey !== undefined && { idempotencyKey }),
          presets: [{ id: 'p1', name: 'One', pluginSelections: selections }],
        });
      };
      instruction.mockRejectedValueOnce(new Error('lost reply'));
      await expect(save('account-a')).rejects.toThrow();
      await save('account-b');
      const key = (call: number): string | undefined =>
        sent(call)[1]._meta?.idempotencyKey;
      if (idempotencyKey === undefined && selections === legacy) {
        expect(key(1)).not.toBe(key(0));
        expect(sent(0)[2].metadata.expectedCloudAccountId).toBe('account-a');
        expect(sent(1)[2].metadata.expectedCloudAccountId).toBe('account-b');
        // Account A's own resend still replays its first attempt.
        await save('account-a');
        expect(sent(2)).toEqual(sent(0));
      } else {
        expect(sent(1)).toEqual(sent(0));
        if (idempotencyKey !== undefined) expect(key(0)).toBe(callerKey);
      }
    }
  });

  it('sends the canonical list when only it is within the wire limit, to either daemon, rather than refusing the save', async () => {
    const atLimit = Array.from({ length: 1_000 }, (_, i) => ({
      serverId: `server-${i}`,
      configId: 'cfg',
    }));
    switchesTo = null;
    for (const revision of [2, 3]) {
      instruction.mockClear();
      revisions = new Map([[PLUGINS, revision]]);
      await expect(
        saveDefaults(plugins([...atLimit, deletedRef])),
      ).resolves.toMatchObject({ written: true });
      const [, params, options] = sent(0);
      expect(params.change).toMatchObject({
        defaultPluginSelections: { mcpServerRefs: atLimit },
      });
      expect(options.metadata).not.toHaveProperty('expectedCloudAccountId');
    }
  });

  it("names the account a Cowork save started under, not one switched to during the daemon session's setup", async () => {
    revisions = new Map([
      [PLUGINS, 3],
      [COWORK, 4],
    ]);
    const presets = [{ id: 'p1', name: 'One', pluginSelections: legacy }];
    await commands().updateCoworkSettings({
      projectId: 'legacy-cowork',
      presets,
    });
    expect(sent(0)[0]).toBe(COWORK);
    expect(sent(0)[1].settings).toMatchObject({
      presets: [{ pluginSelections: { mcpServerRefs: [legacyRef] } }],
    });
    expect(sent(0)[2].metadata.expectedCloudAccountId).toBe('account-a');
  });

  it('names the account a request arrived under when it switches before the save runs, as a queued project save waits', async () => {
    revisions = new Map([
      [PLUGINS, 3],
      [COWORK, 4],
    ]);
    // One chat-project update's commands, built when its request arrives.
    signedIn = 'account-a';
    const request = commands();
    signedIn = 'account-b';
    await request.updateCoworkSettings({
      projectId: 'legacy-cowork',
      presets: [{ id: 'p1', name: 'One', pluginSelections: legacy }],
    });
    const save = request.admitCoworkDefaultPlugins({
      workspaceId: 'legacy-cowork',
      defaultPluginSelections: legacy,
    });
    await save();
    signedIn = 'account-a';
    const settings = commands();
    signedIn = 'account-b';
    await settings.updatePlugins({
      workspaceId: 'legacy-multi',
      source: 'project_settings',
      change: { kind: 'setDefaults', defaultPluginSelections: legacy },
    });
    expect(instruction.mock.calls.map(([name]) => name)).toEqual([
      COWORK,
      PLUGINS,
      PLUGINS,
    ]);
    expect(sent(0)[1].settings).toMatchObject({
      presets: [{ pluginSelections: { mcpServerRefs: [legacyRef] } }],
    });
    for (const call of [1, 2])
      expect(sent(call)[1].change).toMatchObject({
        defaultPluginSelections: { mcpServerRefs: [legacyRef] },
      });
    expect(
      instruction.mock.calls.map(
        ([, , options]) => options.metadata.expectedCloudAccountId,
      ),
    ).toEqual(['account-a', 'account-a', 'account-a']);
  });

  it("keeps an older daemon's legacy refs unchanged, never mapped against another account's list, when the account switches during the daemon session's setup", async () => {
    revisions = new Map([
      [PLUGINS, 2],
      [COWORK, 3],
    ]);
    // Only account A has the connection: B's list would drop A's ref.
    const mainList = jest
      .mocked(AccountMcpMainRoute.listAccountMcpConnectionsOnMain)
      .mockImplementation(() =>
        Promise.resolve(signedIn === 'account-a' ? [conn1] : []),
      );
    // Signed in as A, or signed out, when the request arrives.
    for (const arrival of ['account-a', null]) {
      instruction.mockClear();
      normalize.mockClear();
      mainList.mockClear();
      signedIn = arrival;
      switchesTo = arrival === null ? 'account-a' : 'account-b';
      await expect(saveDefaults(legacy)).resolves.toMatchObject({
        written: true,
      });
      signedIn = arrival;
      const request = commands();
      await request.updateCoworkSettings({
        projectId: 'legacy-cowork',
        defaultPresetId: 'p1',
        presets: [{ id: 'p1', name: 'One', pluginSelections: legacy }],
      });
      signedIn = arrival;
      await request.admitCoworkDefaultPlugins({
        workspaceId: 'legacy-cowork',
        defaultPluginSelections: legacy,
      })();
      expect(instruction.mock.calls.map(([name]) => name)).toEqual([
        PLUGINS,
        COWORK,
        PLUGINS,
      ]);
      for (const call of [0, 2]) {
        expect(sent(call)[1].change).toMatchObject({
          defaultPluginSelections: { mcpServerRefs: [legacyRef] },
        });
        expect(sent(call)[2].metadata).not.toHaveProperty(
          'expectedCloudAccountId',
        );
      }
      expect(sent(1)[1].settings).toMatchObject({
        presets: [{ pluginSelections: { mcpServerRefs: [legacyRef] } }],
      });
      // The kept refs differ from the stored defaults: the chats normalize.
      expect(normalize).toHaveBeenCalled();
    }
    // Without a switch, the arrival account's own list maps them.
    instruction.mockClear();
    signedIn = 'account-a';
    switchesTo = null;
    await expect(saveDefaults(legacy)).resolves.toMatchObject({
      written: true,
    });
    expect(sent(0)[1].change).toMatchObject({
      defaultPluginSelections: { mcpServerRefs: [linear] },
    });
  });
});

/*
 * CAN-9910 curated-receipts. These cases live here, not in
 * daemon-pipeline-definition-route-golden.test.ts (OOM P0, ex-#13787) or the
 * HANDS-OFF daemon.test.ts.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdtemp as mkdtempAsync,
  readFile as readFileAsync,
  realpath as realpathAsync,
  rm as rmAsync,
} from 'node:fs/promises';
import { createServer as createCloudServer } from 'node:http';
import { connectCanopyClient } from '@canopy/core-client/node';
import {
  CANOPY_RUNTIME_QUERY_DEFINITIONS,
  type PlatformProcessTable,
} from '@canopy/core-runtime';
import { createFakeSecretProtection } from '@canopy/core-runtime/platform/testing';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
import {
  CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
  CORE_PIPELINE_SHARED_QUERY_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CoreRuntimeManifestGetResultSchema,
  cloudAccountEndpointAuthority,
  type CoreExecutionStatus,
  type CoreExecutionStatusEventsItem,
  type CoreExecutionStatusGetResult,
} from '@canopy/protocol/canopy-core';
import type * as CuratedCatalog from '../../pipelines/curated-pipeline-catalog';
import type * as CuratedCloudClient from '../../canopy-cloud/client';
import {
  createDaemonPipelineDefinitionRoute,
  createGatedDaemonPipelineDefinitionRoute,
} from '../daemon-pipeline-definition-route';
import { startCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import { createDaemonCloudShareTransport } from '../../../../../core-daemon/src/pipeline-shared';

/*
 * Main's production route sends the definition receipts over the owner
 * session, which alone holds the ownerImport grant, and never over the
 * interface session; nothing runs in main.
 */
describe('the production route sends the receipt ops over the owner session (CAN-9910)', () => {
  const RECEIPT_OPS = [
    ['queries', 'core.pipeline.definition.receipt.get'],
    ['instructions', 'core.pipeline.definition.receipt.unpin'],
    ['instructions', 'core.pipeline.definition.receipt.recordRecovered'],
  ] as const;
  const KEY = 'a'.repeat(64);

  /** A session stand-in that records every call it is asked to send. */
  function session(
    answer: unknown,
    advertised: readonly string[] = RECEIPT_OPS.map(
      ([, operation]) => operation,
    ),
  ): {
    readonly calls: string[];
    readonly query: jest.Mock;
    readonly instruction: jest.Mock;
    readonly manifest: { has: (kind: string, name: string) => boolean };
  } {
    const calls: string[] = [];
    const send = jest.fn((operation: string): Promise<unknown> => {
      calls.push(operation);
      return Promise.resolve(answer);
    });
    const manifest = {
      has: (kind: string, name: string): boolean =>
        kind === 'operations' && advertised.includes(name),
    };
    return { calls, query: send, instruction: send, manifest };
  }

  type Stub = ReturnType<typeof session>;

  /** Main's production route, over a daemon that serves the definitions or not. */
  function gatedReceipts(options: {
    readonly iface: Stub;
    readonly owner?: Stub | Error;
    readonly serves?: boolean;
  }): ReturnType<typeof createGatedDaemonPipelineDefinitionRoute> {
    const { owner } = options;
    return createGatedDaemonPipelineDefinitionRoute({
      clientInstanceId: 'receipts-golden',
      importClientInstanceId: 'receipts-golden-owner',
      connect: () =>
        Promise.resolve({
          ...options.iface,
          serves: (): boolean => options.serves ?? true,
        }),
      import: () => Promise.reject(new Error('No import in this golden.')),
      ...(owner === undefined
        ? {}
        : {
            receiptOwner: (): Promise<never> =>
              owner instanceof Error
                ? Promise.reject(owner)
                : Promise.resolve(owner as never),
          }),
      waitMs: 30,
      pollMs: 10,
    });
  }

  async function sendEveryReceiptOp(
    route: Pick<
      ReturnType<typeof createDaemonPipelineDefinitionRoute>,
      'receiptGet' | 'receiptUnpin' | 'receiptRecordRecovered'
    >,
  ): Promise<PromiseSettledResult<unknown>[]> {
    return Promise.allSettled([
      route.receiptGet({
        operation: 'core.pipeline.definition.import',
        key: KEY,
      }),
      route.receiptUnpin({
        operation: 'core.pipeline.definition.import',
        key: KEY,
        _meta: { idempotencyKey: 'receipt-unpin' },
      }),
      route.receiptRecordRecovered({
        operation: 'core.pipeline.definition.upsert',
        key: KEY,
        fingerprint: 'f'.repeat(64),
        receipt: {
          kind: 'definition',
          definitionId: 'recovered-definition',
          revision: 1,
          checksum: 'recovered-checksum',
          enabled: true,
        },
        _meta: { idempotencyKey: 'receipt-record' },
      }),
    ]);
  }

  it('sends every receipt op over the owner session, never the interface session', async () => {
    const iface = session({});
    const owner = session({ status: 'missing', unpinned: false });
    const settled = await sendEveryReceiptOp(gatedReceipts({ iface, owner }));
    expect(settled.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
      'fulfilled',
    ]);
    expect(owner.calls).toEqual(RECEIPT_OPS.map(([, operation]) => operation));
    expect(iface.calls).toEqual([]);
  });

  it('gates each receipt op on the owner advertising that exact op', async () => {
    const iface = session({});
    const owner = session({ status: 'missing' }, [
      'core.pipeline.definition.receipt.get',
    ]);
    const settled = await sendEveryReceiptOp(gatedReceipts({ iface, owner }));
    expect(settled.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
      'rejected',
    ]);
    expect(owner.calls).toEqual(['core.pipeline.definition.receipt.get']);
    expect(iface.calls).toEqual([]);
  });

  it.each([
    ['no owner session is wired', undefined, true, 'Receipt operations'],
    [
      'the owner session cannot open',
      new Error('owner closed'),
      true,
      'No background service owner session is open.',
    ],
    [
      'an older daemon serves no definitions',
      session({}),
      false,
      'The background service is still updating',
    ],
    [
      'an older daemon serves the definitions but no receipt op',
      session({}, []),
      true,
      'The background service is still updating',
    ],
  ] as const)(
    'refuses every receipt op typed and unsent when %s, with nothing run in main',
    async (_case, owner, serves, message) => {
      const iface = session({});
      const settled = await sendEveryReceiptOp(
        gatedReceipts({ iface, owner, serves }),
      );
      for (const result of settled) {
        expect(result).toMatchObject({
          status: 'rejected',
          reason: {
            payload: {
              kind: 'unavailable',
              code: 'core.pipeline.targetUnavailable',
              message: expect.stringContaining(message) as unknown,
            },
          },
        });
        if (result.status === 'rejected')
          expect(
            (result.reason as Record<symbol, unknown>)[
              Symbol.for('canopy.definition.notSent')
            ],
          ).toBe(true);
      }
      // receipt.get is a query: waiting out an older daemon keeps a
      // query-safe retry, never the write-only same-key resend.
      if (message.startsWith('The background service is still updating'))
        expect(settled[0]).toMatchObject({
          reason: { payload: { retry: { kind: 'same_request' } } },
        });
      expect(iface.calls).toEqual([]);
      if (owner && !(owner instanceof Error)) expect(owner.calls).toEqual([]);
    },
  );

  it("refuses on the runtime's ungated route too when the owner lacks the receipt op", async () => {
    const iface = session({});
    const owner = session({}, []);
    const settled = await sendEveryReceiptOp(
      createDaemonPipelineDefinitionRoute({
        platform: 'linux',
        client: () => Promise.resolve(iface as never),
        ownerClient: () => Promise.resolve(owner as never),
      }),
    );
    expect(
      settled.map((result) =>
        result.status === 'rejected'
          ? [
              (result.reason as { payload: { retry: unknown } }).payload.retry,
              (result.reason as Record<symbol, unknown>)[
                Symbol.for('canopy.definition.notSent')
              ],
            ]
          : result.status,
      ),
    ).toEqual([
      [{ kind: 'same_request' }, true],
      [{ kind: 'same_idempotency_key' }, true],
      [{ kind: 'same_idempotency_key' }, true],
    ]);
    expect(owner.calls).toEqual([]);
    expect(iface.calls).toEqual([]);
  });

  it('refuses not-sent with a query-safe retry when the owner session cannot open', async () => {
    const iface = session({});
    const settled = await sendEveryReceiptOp(
      createDaemonPipelineDefinitionRoute({
        platform: 'linux',
        client: () => Promise.resolve(iface as never),
        ownerClient: () => Promise.reject(new Error('socket closed')),
      }),
    );
    expect(
      settled.map((result) =>
        result.status === 'rejected'
          ? [
              (result.reason as { payload: { retry: unknown } }).payload.retry,
              (result.reason as Record<symbol, unknown>)[
                Symbol.for('canopy.definition.notSent')
              ],
            ]
          : result.status,
      ),
    ).toEqual([
      [{ kind: 'same_request' }, true],
      [{ kind: 'same_idempotency_key' }, true],
      [{ kind: 'same_idempotency_key' }, true],
    ]);
    expect(iface.calls).toEqual([]);
  });
});

/*
 * With the daemon's cloud account selected (every production build), main's
 * pipelines:curated-list IPC (PIPELINE_CHANNELS.CURATED_LIST) reads a curated
 * catalog page only through core.pipeline.curated.list and keeps its page
 * cache. Nothing is fetched from the Cloud in main, so a daemon that can't
 * answer leaves only the cached page.
 */
describe('the curated workflow catalog is read through the daemon (CAN-9910)', () => {
  const ROW = {
    key: 'release-notes',
    name: 'Release notes',
    shortDescription: 'Draft notes',
    icon: 'file',
    version: '1.0.0',
    triggerTypes: ['dispatch' as const],
    scopes: ['worktree' as const],
    jobCount: 1,
    stepCount: 2,
    contentHash: 'a'.repeat(64),
    contentSizeBytes: 120,
    categories: ['writing'],
    popular: false,
    sortOrder: 0,
    revision: 1,
    authorName: null,
    authorUrl: null,
    docsUrl: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const PAGE = { version: 1 as const, data: [ROW], nextCursor: null };
  // The page cache, under the golden's data root; cleared around each case.
  let cacheFile = '';

  async function curatedCatalog(): Promise<{
    list: typeof CuratedCatalog.listCuratedPipelines;
    daemon: jest.SpyInstance;
    cloudJson: jest.SpyInstance;
    CloudError: typeof CuratedCloudClient.CanopyCloudClientError;
  }> {
    const paths = await import('../../lib/paths');
    cacheFile = paths.getCuratedPipelinesCatalogFilePath();
    rmSync(cacheFile, { force: true });
    const cloud = await import('../../canopy-cloud/client');
    const route = await import('../../pipelines/daemon-shared-route');
    jest.spyOn(cloud, 'resolveCanopyCloudCredentialContext').mockResolvedValue({
      baseUrl: 'https://cloud.test',
      apiKey: 'csk_curated_golden',
    });
    return {
      list: (await import('../../pipelines/curated-pipeline-catalog'))
        .listCuratedPipelines,
      daemon: jest.spyOn(route.sharedPipelineDaemon, 'curatedList'),
      cloudJson: jest.spyOn(cloud, 'requestCanopyCloudJson'),
      CloudError: cloud.CanopyCloudClientError,
    };
  }

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(cacheFile, { force: true });
  });

  it('reads the page through the daemon with only the filters set, and caches it', async () => {
    const { list, daemon, cloudJson } = await curatedCatalog();
    daemon.mockResolvedValue(PAGE);
    const request = { q: 'notes', category: '', scope: 'worktree' as const };
    await expect(list(request)).resolves.toEqual({ ...PAGE, stale: false });
    expect(daemon.mock.calls).toEqual([
      [
        { limit: 25, q: 'notes', scope: 'worktree' },
        {
          digest: createHash('sha256')
            .update('csk_curated_golden')
            .digest('hex'),
        },
      ],
    ]);
    // A fresh cached page answers without another read.
    await list(request);
    expect(daemon).toHaveBeenCalledTimes(1);
    expect(cloudJson).not.toHaveBeenCalled();
  });

  it('answers the cached page as stale when the daemon cannot, and never fetches in main', async () => {
    const { list, daemon, cloudJson, CloudError } = await curatedCatalog();
    daemon.mockResolvedValueOnce(PAGE);
    await list({});
    daemon.mockRejectedValue(
      new CloudError('network-error', 'The workflow service is unavailable.'),
    );
    await expect(list({ forceRefresh: true })).resolves.toEqual({
      ...PAGE,
      stale: true,
    });
    await expect(list({ limit: 5 })).rejects.toThrow(
      'The workflow service is unavailable.',
    );
    expect(cloudJson).not.toHaveBeenCalled();
  });

  it('surfaces a Cloud refusal the daemon relays instead of a cached page', async () => {
    const { list, daemon, cloudJson, CloudError } = await curatedCatalog();
    daemon.mockResolvedValueOnce(PAGE);
    await list({});
    daemon.mockRejectedValue(new CloudError('http-error', 'Forbidden', 403));
    await expect(list({ forceRefresh: true })).rejects.toThrow('Forbidden');
    expect(cloudJson).not.toHaveBeenCalled();
  });

  it('keeps an invalid page the daemon refused invalid: no stale page, no retry, no fetch in main', async () => {
    const { list, daemon, cloudJson } = await curatedCatalog();
    daemon.mockResolvedValueOnce(PAGE);
    await list({});
    // The real route over a fake admitted connection to the daemon.
    const store = await import('../../lib/canopy-cloud-account-store');
    const access = await import('../electron-daemon-access');
    const paths = await import('../../lib/paths');
    const entry: CanopyCloudAccountStore.CanopyCloudAccountEntry = {
      // The credential main captured for this read (curatedCatalog()).
      apiKey: 'csk_curated_golden',
      capabilities: [],
      account: {
        id: 'acct-curated',
        email: 'curated@example.com',
        name: 'curated',
        role: 'DEVELOPER',
      },
      organizations: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    jest
      .spyOn(store, 'readCanopyCloudAccountWithStatus')
      .mockResolvedValue({ status: 'ok', entry });
    jest.spyOn(store, 'peekCanopyCloudAccount').mockReturnValue(entry);
    jest
      .spyOn(await import('../../canopy-cloud/config'), 'getCanopyCloudBaseUrl')
      .mockReturnValue('https://cloud.test');
    jest
      .spyOn(
        await import('../../canopy-cloud/daemon-account-provisioning'),
        'daemonCloudAccountAdmissionIdentity',
      )
      .mockResolvedValue('acct-curated');
    const { cloudAccountCredentialDigest } =
      await import('../../canopy-cloud/daemon-account-route');
    jest.spyOn(access, 'getElectronDaemonFilesContext').mockResolvedValue({
      authorityId: 'golden-authority',
      canonicalDataRoot: paths.getDataDir(),
    });
    const sent: string[] = [];
    const client = {
      query: jest.fn((name: string, params: { endpointAuthority?: string }) => {
        sent.push(name);
        if (name === 'core.integration.cloudAccount.custody.get')
          return Promise.resolve({
            state: 'active',
            endpointAuthority: params.endpointAuthority,
            credentialDigest: cloudAccountCredentialDigest(entry.apiKey),
            credentialGeneration: 1,
            sessionExpired: false,
          });
        return Promise.reject(
          new CanopyClientError({
            kind: 'internal',
            code: 'core.pipeline.shared.failed',
            message: 'The workflow service returned an invalid response.',
            retry: { kind: 'never' },
            details: { invalidCloudResult: true },
          }),
        );
      }),
    };
    jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
      get: () =>
        Promise.resolve({ client, signal: new AbortController().signal }),
    } as never);
    await expect(list({ forceRefresh: true })).rejects.toThrow(
      'Invalid curated workflow catalog response.',
    );
    expect(
      sent.filter((name) => name === 'core.pipeline.curated.list'),
    ).toEqual(['core.pipeline.curated.list']);
    expect(cloudJson).not.toHaveBeenCalled();
    // Admission requires main's captured credential on every attempt: after
    // a switch, nothing goes to the daemon.
    sent.length = 0;
    const route = await import('../../pipelines/daemon-shared-route');
    await expect(
      route.sharedPipelineDaemon.curatedList(
        { limit: 25 },
        { digest: 'f'.repeat(64) },
      ),
    ).rejects.toMatchObject({ code: 'network-error' });
    await expect(
      route.sharedPipelineDaemon.curatedList(
        { limit: 25 },
        {
          digest: createHash('sha256')
            .update('csk_curated_golden')
            .digest('hex'),
          accountId: 'acct-other',
        },
      ),
    ).rejects.toMatchObject({ code: 'network-error' });
    expect(sent).toEqual([]);
  });
});

// core.pipeline.curated.list (CAN-9910): the daemon reads one curated
// workflow catalog page under its cloud account, for the proven desktop peer
// only. Kept out of daemon.test.ts, which is HANDS-OFF.
const curatedPosix = process.platform === 'win32' ? describe.skip : describe;

curatedPosix('daemon curated workflow catalog (CAN-9910)', () => {
  const summary = {
    key: 'release-notes',
    name: 'Release notes',
    shortDescription: 'Draft notes',
    icon: 'file',
    version: '1.0.0',
    triggerTypes: ['dispatch'],
    scopes: ['worktree'],
    jobCount: 1,
    stepCount: 2,
    contentHash: 'a'.repeat(64),
    contentSizeBytes: 120,
    categories: ['writing'],
    popular: true,
    sortOrder: 1,
    revision: 3,
    authorName: null,
    authorUrl: null,
    docsUrl: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };

  it('advertises the page only to the proven desktop peer and serves it cut to its summary fields', async () => {
    const calls: { method: string; url: string; authorization?: string }[] = [];
    let body: unknown = {
      version: 1,
      data: [
        { ...summary, rawPipeline: 'name: leaked', apiKey: 'discarded' },
        { ...summary, key: 'future-only', triggerTypes: ['future_trigger'] },
      ],
      nextCursor: 'two',
    };
    const apiKey = 'csk-pipeline-curated-test';
    // Set to hold the next catalog reply until the lease is gone.
    let hold: { reached: () => void; release: Promise<void> } | null = null;
    // Set to answer 403 headers and then drop the connection mid-body.
    let refuseMidBody = false;
    const server = createCloudServer((req, res) => {
      req.resume();
      req.on('end', async () => {
        res.setHeader('content-type', 'application/json');
        if (req.url?.startsWith('/.well-known/')) return res.end('{}');
        if (req.url?.endsWith('/account'))
          return res.end('{"id":"test-account"}');
        // The Labs module's background read once custody is provisioned.
        if (req.url?.startsWith('/api/v1/experiments/'))
          return res.end('{"choices":{}}');
        calls.push({
          method: req.method ?? '',
          url: req.url ?? '',
          authorization: req.headers.authorization,
        });
        if (hold) {
          hold.reached();
          await hold.release;
        }
        if (refuseMidBody) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.write('{"error":{"message":"Forbid');
          setTimeout(() => res.destroy(), 20);
          return;
        }
        res.end(JSON.stringify(body));
      });
    });
    const root = await realpathAsync(
      await mkdtempAsync(join(tmpdir(), 'pcl-')),
    );
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('No listening port');
      const cloud = {
        baseUrl: 'http://127.0.0.1:' + address.port,
        wellKnownNamespace: 'canopy',
        apiNamespace: 'desktop-app',
      };
      const ownerSecret = randomBytes(32);
      const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
      const daemon = await startCanopyDaemon({
        dataRoot: root,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(root, 'secure'),
        coworkManagedDirName: '.canopy',
        environment: process.env,
        ownerSecret,
        secretProtectionFor: () => kit.port,
        cloudAccount: { cloud, activationSelected: true },
      });
      try {
        const dataRootHash = createHash('sha256').update(root).digest('hex');
        const secret = await readFileAsync(daemon.descriptor.tokenRef, 'utf8');
        for (const peer of [false, true]) {
          const client = await connectCanopyClient({
            endpoint: {
              kind: 'socket',
              path: daemon.descriptor.endpoint.path,
              auth: { secret, dataRootHash },
            },
            ...(peer && {
              desktopPeerProof: (id: string): string =>
                createCanopyDesktopPeerProof(ownerSecret, id, dataRootHash),
            }),
            clientName: 'pipeline-curated-list',
            clientVersion: '0',
            definitions: {
              queries: {
                ...CANOPY_RUNTIME_QUERY_DEFINITIONS,
                ...CORE_PIPELINE_SHARED_QUERY_DEFINITIONS,
              },
              instructions: {
                ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
                ...CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
              },
              streams: {},
            },
          });
          try {
            await client.instruction('core.client.lease.acquire', {
              clientInstanceId: 'curated-' + peer,
              interfaceKind: 'desktop',
              label: 'Curated catalog',
              interactive: false,
              foreground: false,
              renewalIntervalMs: 1000,
              _meta: { idempotencyKey: 'curated-lease-' + peer },
            });
            const manifest = CoreRuntimeManifestGetResultSchema.parse(
              await client.query('core.runtime.manifest.get', {}),
            );
            expect(
              manifest.operations.some(
                (op) =>
                  op.available && op.name === 'core.pipeline.curated.list',
              ),
            ).toBe(peer);
            if (!peer) continue;
            await client.instruction(
              'core.integration.cloudAccount.provision',
              {
                entry: {
                  apiKey,
                  account: {
                    id: 'test-account',
                    name: 'Test',
                    email: 'test@example.com',
                    role: 'ADMIN',
                  },
                  authMode: 'oauth',
                  credentialSource: 'oauth_desktop',
                  createdAt: '2026-12-01T00:00:00.000Z',
                  updatedAt: '2026-12-01T00:00:00.000Z',
                },
                endpointAuthority: cloudAccountEndpointAuthority(cloud),
                expectedCredentialDigest: null,
                expectedCredentialGeneration: 0,
              },
            );
            const binding = {
              credentialGeneration: 1,
              _meta: { expectedCloudAccountId: 'test-account' },
            };
            await expect(
              client.query('core.pipeline.curated.list', {
                ...binding,
                _meta: { expectedCloudAccountId: 'other' },
              }),
            ).rejects.toMatchObject({
              payload: { kind: 'failed_precondition' },
            });
            expect(calls).toHaveLength(0);
            expect(
              await client.query('core.pipeline.curated.list', {
                ...binding,
                q: 'notes',
                category: '',
                scope: 'worktree',
              }),
            ).toEqual({ version: 1, data: [summary], nextCursor: 'two' });
            expect(
              calls.map((c) => [c.method, c.url.split('/pipelines')[1]]),
            ).toEqual([['GET', '/curated?limit=25&q=notes&scope=worktree']]);
            expect(calls[0]?.authorization).toBe('Bearer ' + apiKey);
            body = {
              version: 1,
              data: [{ ...summary, jobCount: 0 }],
              nextCursor: null,
            };
            await expect(
              client.query('core.pipeline.curated.list', binding),
            ).rejects.toMatchObject({
              payload: {
                kind: 'internal',
                code: 'core.pipeline.shared.failed',
                details: { invalidCloudResult: true },
              },
            });
            // A refusal whose body breaks keeps its 403, generic and unretried.
            refuseMidBody = true;
            const before = calls.length;
            await expect(
              client.query('core.pipeline.curated.list', binding),
            ).rejects.toMatchObject({
              payload: {
                message: 'The workflow service declined the request.',
                details: { httpStatus: 403, validatedServerError: false },
              },
            });
            expect(calls).toHaveLength(before + 1);
            refuseMidBody = false;
            // Lease-bound: losing the lease fences the reply in flight, and
            // the proven peer with no live lease is refused before any call.
            body = { version: 1, data: [summary], nextCursor: null };
            const reached = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            hold = { reached: reached.resolve, release: release.promise };
            const inFlight = client.query(
              'core.pipeline.curated.list',
              binding,
            );
            inFlight.catch(() => undefined);
            await reached.promise;
            hold = null;
            await client.instruction('core.client.lease.release', {
              reason: 'replaced',
            });
            release.resolve();
            await expect(inFlight).rejects.toMatchObject({
              payload: { kind: 'cancelled' },
            });
            const sent = calls.length;
            await expect(
              client.query('core.pipeline.curated.list', binding),
            ).rejects.toMatchObject({
              payload: { code: 'core.runtime.notAdmitted' },
            });
            expect(calls).toHaveLength(sent);
          } finally {
            await client.close();
          }
        }
      } finally {
        await daemon.stop('test');
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rmAsync(root, { recursive: true, force: true });
    }
  }, 30000);

  // One real 401 notifies twice (on report, then once custody is read), and
  // each notice can land during a re-check read.
  // A second superseded re-check keeps the refusal's kind and status only:
  // no server text or details are tied to an account it could not fence,
  // and a 401 is still recorded.
  it.each([
    [1, 403, 'Forbidden'],
    [2, 403, 'The workflow service declined the request.'],
    [2, 401, 'The workflow service declined the request.'],
  ])(
    'keeps a received refusal when a concurrent 401 notifies %i time(s) during the account re-check (%i)',
    async (notices, status, message) => {
      let reads = 0;
      let sessionExpired = false;
      let invalidate = (): void => undefined;
      const authority = {
        beginProbe: (): object => ({}),
        onAccountChanged: (): (() => void) => (): void => undefined,
        onCustodyInvalidated: (listener: () => void): (() => void) => {
          invalidate = listener;
          return (): void => undefined;
        },
        read: (): Promise<unknown> => {
          reads += 1;
          // The re-check after the reply: another request records its 401
          // (custody invalidated, session expired) while this read is pending.
          if (reads >= 2 && reads <= 1 + notices) {
            sessionExpired = true;
            invalidate();
          }
          return Promise.resolve({
            kind: 'ok',
            record: { accountId: 'acct-race', apiKey: 'csk-race' },
            sessionExpired,
            credentialGeneration: 1,
          });
        },
        recordCredentialRejected: jest.fn(
          (): Promise<void> => Promise.resolve(),
        ),
      };
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(
        (): Promise<Response> =>
          Promise.resolve(
            new Response(JSON.stringify({ error: 'Forbidden' }), {
              status,
              headers: {
                'content-type': 'application/json',
                'x-request-id': 'req-race',
              },
            }),
          ),
      );
      try {
        const transport = createDaemonCloudShareTransport(
          { authority } as never,
          { baseUrl: 'http://127.0.0.1:9', apiNamespace: 'canopy' } as never,
          {
            resource: 'pipelines',
            code: 'core.pipeline.shared',
            service: 'workflow',
          },
        );
        const ctx = {
          signal: new AbortController().signal,
          metadata: { expectedCloudAccountId: 'acct-race' },
        };
        const error: unknown = await transport
          .send(ctx as never, 1, '/curated')
          .catch((caught: unknown) => caught);
        // A typed refusal carrying the received status, never an outage, and
        // no second Cloud call.
        expect(error).toMatchObject({
          payload: {
            kind: status === 401 ? 'unauthenticated' : 'permission_denied',
            message,
            details: { httpStatus: status, validatedServerError: true },
          },
        });
        expect(
          (error as { payload: { details: Record<string, unknown> } }).payload
            .details.requestId,
        ).toBe(notices === 1 ? 'req-race' : undefined);
        expect(authority.recordCredentialRejected).toHaveBeenCalledTimes(
          status === 401 ? 1 : 0,
        );
        expect(
          (error as { payload: { details: Record<string, unknown> } }).payload
            .details.networkFailure,
        ).toBeUndefined();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(reads).toBe(3);
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );
});

/*
 * core.pipeline.installPin.{resolve,verify} (CAN-9910): the daemon
 * reads a schedule's shared workflow pin (and, for a package, the manifest
 * it names) under its cloud account, for the proven desktop peer only.
 */
import {
  canonicalizePipelinePackageManifest,
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION,
} from '@canopy/protocol/pipelines';
import type * as PackageService from '../../pipelines/pipeline-package-service';

curatedPosix('daemon shared workflow install pin (CAN-9910)', () => {
  it('pins and verifies both distribution modes and refuses moved or foreign packages', async () => {
    const rawPipeline = 'name: Pinned\njobs: {}\n';
    const contentHash = createHash('sha256').update(rawPipeline).digest('hex');
    const manifest = {
      version: PIPELINE_PACKAGE_VERSION,
      pipelineContentHash: contentHash,
      resources: [],
      bindings: [],
      environmentRequirements: [],
      totalFiles: 0,
      totalBytes: 0,
    };
    const digestOf = (value: typeof manifest): string =>
      'pp:v1:' +
      createHash('sha256')
        .update(canonicalizePipelinePackageManifest(value))
        .digest('base64url');
    const digest = digestOf(manifest);
    const owner = { type: 'user', id: 'test-account', name: 'Test' };
    const detail = (
      extra: Record<string, unknown>,
    ): Record<string, unknown> => ({
      id: 'wf-1',
      name: 'Pinned',
      description: '',
      icon: 'file',
      version: '1',
      triggerTypes: ['dispatch'],
      createdBy: { id: 'test-account', name: 'Test' },
      owner,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      canUpdate: true,
      canDelete: true,
      rawPipeline,
      contentHash,
      ...extra,
    });
    const packageSummary = {
      digest,
      version: 1,
      totalFiles: 0,
      totalBytes: 0,
      resources: [],
      environmentRequirements: [],
    };
    let shared: Record<string, unknown> = detail({});
    let served: unknown = { digest, manifest };
    const calls: string[] = [];
    const server = createCloudServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.url?.startsWith('/.well-known/')) return res.end('{}');
        if (req.url?.endsWith('/account'))
          return res.end('{"id":"test-account"}');
        if (req.url?.startsWith('/api/v1/experiments/'))
          return res.end('{"choices":{}}');
        calls.push(
          `${req.method} ${req.url} ${req.headers.authorization ?? '-'} v${String(req.headers['x-pipeline-package-version'])}`,
        );
        if (req.url?.startsWith('/api/v1/pipelines/wf-1/package')) {
          // An older deployment names the package version it still serves.
          if (req.headers['x-pipeline-package-version'] !== '5')
            return res.writeHead(426).end(
              JSON.stringify({
                code: 'pipeline_package_client_upgrade_required',
                requiredPackageVersion: 5,
              }),
            );
          return res.end(JSON.stringify(served));
        }
        // Cloud finds a UUID in any case and answers its canonical form.
        if (req.url?.toLowerCase() === '/api/v1/desktop-app/pipelines/wf-1')
          return res.end(JSON.stringify(shared));
        res.writeHead(404);
        res.end('{"error":"Not found"}');
      });
    });
    const root = await realpathAsync(
      await mkdtempAsync(join(tmpdir(), 'pin-')),
    );
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('No listening port');
      const cloud = {
        baseUrl: 'http://127.0.0.1:' + address.port,
        wellKnownNamespace: 'canopy',
        apiNamespace: 'desktop-app',
      };
      const ownerSecret = randomBytes(32);
      const kit = createFakeSecretProtection({ backend: 'macos_keychain' });
      const daemon = await startCanopyDaemon({
        dataRoot: root,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(root, 'secure'),
        coworkManagedDirName: '.canopy',
        environment: process.env,
        ownerSecret,
        secretProtectionFor: () => kit.port,
        cloudAccount: { cloud, activationSelected: true },
      });
      try {
        const dataRootHash = createHash('sha256').update(root).digest('hex');
        const secret = await readFileAsync(daemon.descriptor.tokenRef, 'utf8');
        for (const peer of [false, true]) {
          const client = await connectCanopyClient({
            endpoint: {
              kind: 'socket',
              path: daemon.descriptor.endpoint.path,
              auth: { secret, dataRootHash },
            },
            ...(peer && {
              desktopPeerProof: (id: string): string =>
                createCanopyDesktopPeerProof(ownerSecret, id, dataRootHash),
            }),
            clientName: 'pipeline-install-pin',
            clientVersion: '0',
            definitions: {
              queries: {
                ...CANOPY_RUNTIME_QUERY_DEFINITIONS,
                ...CORE_PIPELINE_SHARED_QUERY_DEFINITIONS,
              },
              instructions: {
                ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
                ...CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
              },
              streams: {},
            },
          });
          try {
            await client.instruction('core.client.lease.acquire', {
              clientInstanceId: 'pin-' + peer,
              interfaceKind: 'desktop',
              label: 'Install pin',
              interactive: false,
              foreground: false,
              renewalIntervalMs: 1000,
              _meta: { idempotencyKey: 'pin-lease-' + peer },
            });
            const manifestResult = CoreRuntimeManifestGetResultSchema.parse(
              await client.query('core.runtime.manifest.get', {}),
            );
            for (const name of [
              'core.pipeline.installPin.resolve',
              'core.pipeline.installPin.verify',
            ])
              expect(
                manifestResult.operations.some(
                  (op) => op.available && op.name === name,
                ),
              ).toBe(peer);
            if (!peer) continue;
            const apiKey = 'csk-pipeline-pin-test';
            await client.instruction(
              'core.integration.cloudAccount.provision',
              {
                entry: {
                  apiKey,
                  account: {
                    id: 'test-account',
                    name: 'Test',
                    email: 'test@example.com',
                    role: 'ADMIN',
                  },
                  authMode: 'oauth',
                  credentialSource: 'oauth_desktop',
                  createdAt: '2026-12-01T00:00:00.000Z',
                  updatedAt: '2026-12-01T00:00:00.000Z',
                },
                endpointAuthority: cloudAccountEndpointAuthority(cloud),
                expectedCredentialDigest: null,
                expectedCredentialGeneration: 0,
              },
            );
            const binding = {
              credentialGeneration: 1,
              _meta: { expectedCloudAccountId: 'test-account' },
            };
            const resolve = (): Promise<unknown> =>
              client.query('core.pipeline.installPin.resolve', {
                remoteId: 'wf-1',
                ...binding,
              });
            const verify = (installPin: {
              pipelineContentHash: string;
              distributionMode: 'package' | 'definition_only';
              packageDigest?: string;
            }): Promise<unknown> =>
              client.query('core.pipeline.installPin.verify', {
                remoteId: 'wf-1',
                installPin,
                ...binding,
              });
            const target = { name: 'Pinned', owner };
            // Another account is refused before any Cloud call.
            await expect(
              client.query('core.pipeline.installPin.resolve', {
                remoteId: 'wf-1',
                ...binding,
                _meta: { expectedCloudAccountId: 'other' },
              }),
            ).rejects.toMatchObject({
              payload: { kind: 'failed_precondition' },
            });
            expect(calls).toHaveLength(0);
            // A definition share pins its YAML hash.
            const definitionPin = {
              pipelineContentHash: contentHash,
              distributionMode: 'definition_only' as const,
            };
            expect(await resolve()).toEqual({
              status: 'pinned',
              ...target,
              installPin: definitionPin,
              rawPipeline,
            });
            expect(calls).toEqual([
              `GET /api/v1/desktop-app/pipelines/wf-1 Bearer ${apiKey} v${PIPELINE_PACKAGE_CLIENT_VERSION}`,
            ]);
            expect(await verify(definitionPin)).toEqual({
              status: 'verified',
              ...target,
              installPin: definitionPin,
            });
            expect(
              await verify({
                ...definitionPin,
                pipelineContentHash: 'b'.repeat(64),
              }),
            ).toEqual({ status: 'mismatch', ...target });
            // A package share pins its digest and checks the manifest.
            shared = detail({
              distributionMode: 'package',
              package: packageSummary,
            });
            const packagePin = {
              pipelineContentHash: contentHash,
              distributionMode: 'package' as const,
              packageDigest: digest,
            };
            expect(await resolve()).toEqual({
              status: 'pinned',
              ...target,
              installPin: packagePin,
              rawPipeline,
            });
            calls.length = 0;
            expect(await verify(packagePin)).toEqual({
              status: 'verified',
              ...target,
              installPin: packagePin,
            });
            // The package read takes the older version a 426 names.
            const packageRead = `GET /api/v1/pipelines/wf-1/package?expectedPackageDigest=${encodeURIComponent(digest)} Bearer ${apiKey}`;
            expect(calls).toEqual([
              `GET /api/v1/desktop-app/pipelines/wf-1 Bearer ${apiKey} v${PIPELINE_PACKAGE_CLIENT_VERSION}`,
              `${packageRead} v${PIPELINE_PACKAGE_CLIENT_VERSION}`,
              `${packageRead} v5`,
            ]);
            expect(await verify(definitionPin)).toEqual({
              status: 'mismatch',
              ...target,
            });
            // The served package must be the pinned one, for this workflow.
            for (const bad of [
              { digest: 'pp:v1:other', manifest },
              { digest, manifest: { ...manifest, totalFiles: 1 } },
              {
                digest,
                manifest: { ...manifest, pipelineContentHash: 'c'.repeat(64) },
              },
              { digest },
            ]) {
              served = bad;
              expect(await verify(packagePin)).toEqual({
                status: 'packageMismatch',
                ...target,
              });
            }
            // A valid package, pinned and served, for another workflow's YAML.
            const foreign = {
              ...manifest,
              pipelineContentHash: 'c'.repeat(64),
            };
            const foreignDigest = digestOf(foreign);
            shared = detail({
              distributionMode: 'package',
              package: { ...packageSummary, digest: foreignDigest },
            });
            served = { digest: foreignDigest, manifest: foreign };
            expect(
              await verify({ ...packagePin, packageDigest: foreignDigest }),
            ).toEqual({ status: 'packageMismatch', ...target });
            // The same workflow named in another case still pins.
            shared = detail({});
            await expect(
              client.query('core.pipeline.installPin.resolve', {
                remoteId: 'WF-1',
                ...binding,
              }),
            ).resolves.toMatchObject({ status: 'pinned' });
            // Another workflow's detail never pins this one.
            shared = { ...detail({}), id: 'wf-2' };
            await expect(resolve()).rejects.toMatchObject({
              payload: {
                kind: 'internal',
                details: { invalidCloudResult: true },
              },
            });
            // A package share without a digest has nothing to pin.
            shared = detail({ distributionMode: 'package' });
            expect(await resolve()).toEqual({
              status: 'unpinnable',
              ...target,
            });
            expect(
              await verify({
                pipelineContentHash: contentHash,
                distributionMode: 'package',
              }),
            ).toEqual({ status: 'unverifiable', ...target });
          } finally {
            await client.close();
          }
        }
      } finally {
        await daemon.stop('test');
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rmAsync(root, { recursive: true, force: true });
    }
  }, 30000);
});

/*
 * With the daemon's cloud account selected, main's
 * automations:shared-pipeline-pin:{resolve,verify} IPC reads the pin only
 * through core.pipeline.installPin.*: main keeps the context check on
 * the reported owner and its messages, and fetches nothing from the Cloud.
 */
describe('shared workflow pins are read through the daemon (CAN-9910)', () => {
  const owner = { type: 'user' as const, id: 'acct', name: 'Me' };
  const pin = {
    pipelineContentHash: 'a'.repeat(64),
    distributionMode: 'package' as const,
    packageDigest: 'pp:v1:abc',
  };

  async function pins(): Promise<{
    service: typeof PackageService;
    resolve: jest.SpyInstance;
    verify: jest.SpyInstance;
    cloudGet: jest.SpyInstance;
    context: jest.SpyInstance;
  }> {
    const route = await import('../../pipelines/daemon-shared-route');
    const client = await import('../../pipelines/canopy-server-client');
    const lanes = await import('../../pipelines/resource-lanes');
    jest.spyOn(lanes, 'pipelineResourceContextEnabled').mockReturnValue(true);
    jest.spyOn(lanes, 'pipelineContextSnapshot').mockResolvedValue('lane-1');
    jest
      .spyOn(lanes, 'assertPipelineContextSnapshot')
      .mockResolvedValue(undefined);
    return {
      service: await import('../../pipelines/pipeline-package-service'),
      resolve: jest.spyOn(route.sharedPipelineDaemon, 'resolveInstallPin'),
      verify: jest.spyOn(route.sharedPipelineDaemon, 'verifyInstallPin'),
      cloudGet: jest.spyOn(client, 'getSharedPipeline'),
      context: jest
        .spyOn(lanes, 'assertPipelineContext')
        .mockResolvedValue(undefined),
    };
  }

  afterEach(() => jest.restoreAllMocks());

  it('resolves through the daemon and checks the owner it reports', async () => {
    const { service, resolve, cloudGet, context } = await pins();
    resolve.mockResolvedValueOnce({
      status: 'pinned',
      name: 'Pinned',
      owner,
      installPin: pin,
      rawPipeline: 'name: Pinned',
    });
    await expect(
      service.getSharedPipelineAutomationInstallPin('wf-1'),
    ).resolves.toEqual({ installPin: pin, rawPipeline: 'name: Pinned' });
    expect(resolve).toHaveBeenCalledWith('wf-1', 'lane-1');
    expect(context).toHaveBeenCalledWith({ owner });
    resolve.mockResolvedValueOnce({ status: 'unpinnable', name: 'Pinned' });
    await expect(
      service.getSharedPipelineAutomationInstallPin('wf-1'),
    ).rejects.toThrow(
      'The current version of "Pinned" could not be pinned. Refresh and try again.',
    );
    expect(cloudGet).not.toHaveBeenCalled();
  });

  it('serves the registered automations:shared-pipeline-pin IPC through core.pipeline.installPin.resolve and core.pipeline.installPin.verify', async () => {
    const { resolve, verify, cloudGet } = await pins();
    const automations = await import('../../automations/service');
    jest.spyOn(automations, 'getAutomationsService').mockReturnValue({
      setCloudScheduleRemote: jest.fn(),
      setCloudScheduleHost: jest.fn(),
      configure: jest.fn(),
    } as never);
    const electron = await import('electron');
    const handlers = new Map<
      string,
      (event: unknown, request: unknown) => Promise<unknown>
    >();
    const handle = jest.spyOn(electron.ipcMain, 'handle').mockImplementation(((
      channel: string,
      handler: (event: unknown, request: unknown) => Promise<unknown>,
    ) => {
      handlers.set(channel, handler);
    }) as never);
    const mockedRegister = jest.mocked(registerIpcHandler);
    const previousImpl = mockedRegister.getMockImplementation();
    mockedRegister.mockImplementation(
      jest.requireActual<{ registerIpcHandler: typeof registerIpcHandler }>(
        '../../ipc/register',
      ).registerIpcHandler,
    );
    try {
      (await import('../../ipc/automations')).registerAutomationsHandlers({
        getMainWindow: () => null,
        getAppAdvisorWindow: () => null,
      } as never);
    } finally {
      if (previousImpl) mockedRegister.mockImplementation(previousImpl);
      else mockedRegister.mockReset();
      handle.mockRestore();
    }
    expect(IPC_CHANNELS.automationsSharedPipelinePinResolve).toBe(
      'automations:shared-pipeline-pin:resolve',
    );
    expect(IPC_CHANNELS.automationsSharedPipelinePinVerify).toBe(
      'automations:shared-pipeline-pin:verify',
    );
    const event = { sender: { id: 1 } };
    const resolveHandler = handlers.get(
      IPC_CHANNELS.automationsSharedPipelinePinResolve,
    );
    const verifyHandler = handlers.get(
      IPC_CHANNELS.automationsSharedPipelinePinVerify,
    );
    if (!resolveHandler || !verifyHandler)
      throw new Error('shared-pipeline-pin handlers missing');
    // Each sends its core.pipeline.installPin.* query through the route.
    resolve.mockResolvedValueOnce({
      status: 'pinned',
      name: 'Pinned',
      owner,
      installPin: pin,
      rawPipeline: 'name: Pinned',
    });
    await expect(resolveHandler(event, { remoteId: 'wf-1' })).resolves.toEqual({
      installPin: pin,
      rawPipeline: 'name: Pinned',
    });
    expect(resolve).toHaveBeenCalledWith('wf-1', 'lane-1');
    verify.mockResolvedValueOnce({
      status: 'verified',
      name: 'Pinned',
      owner,
      installPin: pin,
    });
    await expect(
      verifyHandler(event, { remoteId: 'wf-1', installPin: pin }),
    ).resolves.toEqual(pin);
    expect(verify).toHaveBeenCalledWith('wf-1', pin, 'lane-1');
    expect(cloudGet).not.toHaveBeenCalled();
  });

  it('maps each verify answer to the error main reported', async () => {
    const { service, verify, cloudGet, context } = await pins();
    verify.mockResolvedValueOnce({
      status: 'verified',
      name: 'Pinned',
      owner,
      installPin: pin,
    });
    await expect(
      service.verifySharedPipelineAutomationInstallPin('wf-1', pin),
    ).resolves.toEqual(pin);
    expect(verify).toHaveBeenCalledWith('wf-1', pin, 'lane-1');
    expect(context).toHaveBeenCalledWith({ owner });
    verify.mockResolvedValueOnce({ status: 'mismatch', name: 'Pinned' });
    await expect(
      service.verifySharedPipelineAutomationInstallPin('wf-1', pin),
    ).rejects.toBeInstanceOf(service.SharedPipelinePinMismatchError);
    verify.mockResolvedValueOnce({ status: 'unverifiable', name: 'Pinned' });
    await expect(
      service.verifySharedPipelineAutomationInstallPin('wf-1', pin),
    ).rejects.toThrow(
      'The pinned version of "Pinned" could not be verified. Refresh and try again.',
    );
    verify.mockResolvedValueOnce({ status: 'packageMismatch', name: 'Pinned' });
    await expect(
      service.verifySharedPipelineAutomationInstallPin('wf-1', pin),
    ).rejects.toThrow(
      'Shared workflow package does not match its workflow YAML',
    );
    expect(cloudGet).not.toHaveBeenCalled();
  });
});

/*
 * CAN-9907 R208: core.execution.status.get routes to core-daemon on macOS,
 * Linux and Windows over main's observed live daemon session, answering
 * resource-monitor:get-snapshot and core.execution.status.get with a fresh
 * daemon read while keeping no-session, older-daemon, and timeout fallbacks
 * non-throwing and non-spawning.
 */
describe('daemon execution status get route (CAN-9907 R208)', () => {
  const makeDaemonStatus = (
    overrides: Partial<CoreExecutionStatus> = {},
  ): CoreExecutionStatus => ({
    sampledAt: new Date().toISOString(),
    cpuPercent: 4.5,
    memoryRssBytes: 64 * 1024 * 1024,
    processCount: 1,
    pressure: {
      level: 'ok',
      reasons: [],
      warningMemoryBytes: 2 * 1024 * 1024 * 1024,
      criticalMemoryBytes: 4 * 1024 * 1024 * 1024,
    },
    groups: [
      {
        id: 'terminal',
        label: 'Terminals',
        cpuPercent: 4.5,
        memoryRssBytes: 64 * 1024 * 1024,
        processCount: 1,
        items: [
          {
            id: 'terminal-host:1',
            kind: 'terminal',
            groupId: 'terminal',
            label: 'Terminal host',
            pid: 99_401,
            cpuPercent: 4.5,
            memoryRssBytes: 64 * 1024 * 1024,
            processCount: 1,
            status: 'running',
            metadataType: 'generic',
          },
        ],
      },
    ],
    families: {
      pipeline: { active: 0, pending: 0, maxActive: null, blocked: false },
      script: { active: 0, pending: 0, maxActive: null, blocked: false },
      terminal: { active: 1, pending: 0, maxActive: null, blocked: false },
      codeGraph: { active: 0, pending: 0, maxActive: null, blocked: false },
    },
    memoryGuardBlocked: false,
    ...overrides,
  });

  type StatusQueryImpl = (
    name: 'core.execution.status.get',
    params: Record<string, never>,
    callOptions?: {
      readonly metadata?: { readonly deadlineAt?: string };
      readonly signal?: AbortSignal;
    },
  ) => Promise<CoreExecutionStatusGetResult>;

  interface MockStatusSessionFixture {
    readonly session: {
      readonly client: {
        readonly signal: AbortSignal;
        readonly manifest: {
          readonly has: jest.Mock<boolean, ['operations' | 'streams', string]>;
        };
        readonly openStream: jest.Mock<
          Promise<{
            close: () => void;
            onFrame: () => () => void;
            done: Promise<void>;
          }>,
          []
        >;
        readonly query: jest.Mock<
          Promise<CoreExecutionStatusGetResult>,
          Parameters<StatusQueryImpl>
        >;
      };
      readonly lease: {
        state: 'active' | 'reconnecting' | 'failed' | 'released';
      };
    };
    readonly controller: AbortController;
    readonly query: jest.Mock<
      Promise<CoreExecutionStatusGetResult>,
      Parameters<StatusQueryImpl>
    >;
    readonly openStream: jest.Mock<
      Promise<{
        close: () => void;
        onFrame: () => () => void;
        done: Promise<void>;
      }>,
      []
    >;
    readonly has: jest.Mock<boolean, ['operations' | 'streams', string]>;
  }

  const makeMockSession = (options: {
    queryImpl?: StatusQueryImpl;
    hasStatusGet?: boolean;
    leaseState?: 'active' | 'reconnecting' | 'failed' | 'released';
  }): MockStatusSessionFixture => {
    const controller = new AbortController();
    const defaultQuery: StatusQueryImpl =
      (): Promise<CoreExecutionStatusGetResult> =>
        Promise.resolve({ status: makeDaemonStatus() });
    const query = jest.fn<
      Promise<CoreExecutionStatusGetResult>,
      Parameters<StatusQueryImpl>
    >(options.queryImpl ?? defaultQuery);
    const openStream = jest.fn<
      Promise<{
        close: () => void;
        onFrame: () => () => void;
        done: Promise<void>;
      }>,
      []
    >(() =>
      Promise.resolve({
        close: (): void => undefined,
        onFrame: (): (() => void) => (): void => undefined,
        done: Promise.resolve(),
      }),
    );
    const has = jest.fn<boolean, ['operations' | 'streams', string]>(
      (section, name): boolean => {
        if (section === 'operations' && name === 'core.execution.status.get') {
          return options.hasStatusGet ?? true;
        }
        return true;
      },
    );
    const session = {
      client: {
        signal: controller.signal,
        manifest: { has },
        openStream,
        query,
      },
      lease: { state: options.leaseState ?? 'active' },
    };
    return { session, controller, query, openStream, has };
  };

  it('defines core.execution.status.get on ELECTRON_DAEMON_DEFINITIONS and selects darwin, linux, and win32', async () => {
    expect(
      Object.prototype.hasOwnProperty.call(
        ELECTRON_DAEMON_DEFINITIONS.queries,
        'core.execution.status.get',
      ),
    ).toBe(true);
    const mod = await import('../daemon-execution-status');
    expect(mod.DAEMON_EXECUTION_STATUS_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'reads core.execution.status.get over the observed daemon session on %s and skips when disabled',
    async (platform) => {
      const mod = await import('../daemon-execution-status');
      const fresh = makeDaemonStatus({ cpuPercent: 12.5 });
      const { session, query } = makeMockSession({
        queryImpl: (): Promise<CoreExecutionStatusGetResult> =>
          Promise.resolve({ status: fresh }),
      });
      const source = mod.createDaemonExecutionStatusSource({
        platform,
        platforms: mod.DAEMON_EXECUTION_STATUS_READ_PLATFORMS,
      });
      const received: Array<CoreExecutionStatus | null> = [];
      source.subscribe((s) => received.push(s));
      source.observe(session);

      const result = await source.read();
      expect(result).toEqual(fresh);
      expect(source.current()).toEqual(fresh);
      expect(received).toContainEqual(fresh);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0]?.[0]).toBe('core.execution.status.get');
      expect(query.mock.calls[0]?.[1]).toEqual({});
      expect(query.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
      const deadlineAt = query.mock.calls[0]?.[2]?.metadata?.deadlineAt;
      expect(typeof deadlineAt).toBe('string');
      expect(Number.isFinite(Date.parse(deadlineAt ?? ''))).toBe(true);
      source.close();

      const disabled = mod.createDaemonExecutionStatusSource({
        platform,
        platforms: {
          ...mod.DAEMON_EXECUTION_STATUS_READ_PLATFORMS,
          [platform]: false,
        },
      });
      const disabledMock = makeMockSession({});
      disabled.observe(disabledMock.session);
      expect(await disabled.read()).toBeNull();
      expect(disabledMock.query).not.toHaveBeenCalled();
      disabled.close();
    },
  );

  it('never starts a session when none is observed, memoizes older-daemon refusals, and bounds hung reads', async () => {
    const mod = await import('../daemon-execution-status');

    // No session observed: returns null without throwing.
    const empty = mod.createDaemonExecutionStatusSource({ platform: 'win32' });
    await expect(empty.read()).resolves.toBeNull();
    empty.close();

    // Older daemon without core.execution.status.get in manifest: never queried.
    const older = mod.createDaemonExecutionStatusSource({ platform: 'darwin' });
    const olderMock = makeMockSession({ hasStatusGet: false });
    older.observe(olderMock.session);
    await expect(older.read()).resolves.toBeNull();
    await expect(older.read()).resolves.toBeNull();
    expect(olderMock.query).not.toHaveBeenCalled();
    older.close();

    // Daemon that refuses capability_unavailable: memoized per connection.
    const refusing = mod.createDaemonExecutionStatusSource({
      platform: 'linux',
    });
    const refusingMock = makeMockSession({
      queryImpl: (): Promise<CoreExecutionStatusGetResult> =>
        Promise.reject(
          new CanopyClientError({
            kind: 'capability_unavailable',
            message: 'Not served.',
            retry: { kind: 'never' },
          }),
        ),
    });
    refusing.observe(refusingMock.session);
    await expect(refusing.read()).resolves.toBeNull();
    await expect(refusing.read()).resolves.toBeNull();
    expect(refusingMock.query).toHaveBeenCalledTimes(1);
    refusing.close();

    // Hung daemon read: sends wire deadlineAt, returns within readTimeoutMs
    // without throwing, and reuses the unresolved in-flight query instead of
    // stacking a second request on repeated reads.
    const hung = mod.createDaemonExecutionStatusSource({
      platform: 'darwin',
      readTimeoutMs: 40,
    });
    let resolveHung:
      | ((value: CoreExecutionStatusGetResult) => void)
      | undefined;
    const hungMock = makeMockSession({
      queryImpl: (): Promise<CoreExecutionStatusGetResult> =>
        new Promise((resolve) => {
          resolveHung = resolve;
        }),
    });
    hung.observe(hungMock.session);
    await expect(hung.read()).resolves.toBeNull();
    // Repeated read while the earlier daemon query is still unresolved must not
    // send another request on the shared connection.
    await expect(hung.read()).resolves.toBeNull();
    expect(hungMock.query).toHaveBeenCalledTimes(1);
    const hungDeadline =
      hungMock.query.mock.calls[0]?.[2]?.metadata?.deadlineAt;
    expect(typeof hungDeadline).toBe('string');
    expect(Number.isFinite(Date.parse(hungDeadline ?? ''))).toBe(true);
    // Once the earlier query settles, a subsequent read may issue a new query.
    const recovered = makeDaemonStatus({ cpuPercent: 9.5 });
    resolveHung?.({ status: recovered });
    await Promise.resolve();
    await Promise.resolve();
    expect(hung.current()).toEqual(recovered);
    hung.close();
  });

  it('skips non-active leases on the stream fast path and drops replies after lease eviction', async () => {
    const mod = await import('../daemon-execution-status');
    const source = mod.createDaemonExecutionStatusSource({
      platform: 'darwin',
      readTimeoutMs: 2_000,
    });
    let resolveQuery:
      | ((value: CoreExecutionStatusGetResult) => void)
      | undefined;
    const { session, query } = makeMockSession({
      queryImpl: (): Promise<CoreExecutionStatusGetResult> =>
        new Promise((resolve) => {
          resolveQuery = resolve;
        }),
    });
    source.observe(session);
    // Let openStream attach so the stream fast path is populated.
    await Promise.resolve();
    await Promise.resolve();

    // Evicted lease must not send on the stream fast path.
    session.lease.state = 'reconnecting';
    await expect(source.read()).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();

    // Active lease starts a read; if evicted before reply arrives, reply is not published.
    session.lease.state = 'active';
    const pending = source.read();
    expect(query).toHaveBeenCalledTimes(1);
    session.lease.state = 'reconnecting';
    resolveQuery?.({ status: makeDaemonStatus({ cpuPercent: 22 }) });
    await expect(pending).resolves.toBeNull();
    expect(source.current()).toBeNull();
    source.close();
  });

  it('coalesces concurrent reads while isolating a single aborted caller', async () => {
    const mod = await import('../daemon-execution-status');
    const fresh = makeDaemonStatus({ cpuPercent: 18 });
    let resolveQuery:
      | ((value: CoreExecutionStatusGetResult) => void)
      | undefined;
    const { session, query } = makeMockSession({
      queryImpl: (): Promise<CoreExecutionStatusGetResult> =>
        new Promise((resolve) => {
          resolveQuery = resolve;
        }),
    });
    const source = mod.createDaemonExecutionStatusSource({
      platform: 'darwin',
      readTimeoutMs: 2_000,
    });
    source.observe(session);

    const callerAbort = new AbortController();
    const first = source.read({ signal: callerAbort.signal });
    const second = source.read();
    expect(query).toHaveBeenCalledTimes(1);

    callerAbort.abort();
    await expect(first).resolves.toBeNull();
    resolveQuery?.({ status: fresh });
    await expect(second).resolves.toEqual(fresh);
    source.close();
  });

  it('switches to a lease replacement client and drops late replies from the replaced client', async () => {
    const mod = await import('../daemon-execution-status');
    let resolveOld: ((value: CoreExecutionStatusGetResult) => void) | undefined;
    const oldStatus = makeDaemonStatus({ cpuPercent: 11 });
    const newStatus = makeDaemonStatus({ cpuPercent: 33 });
    const oldMock = makeMockSession({
      queryImpl: (): Promise<CoreExecutionStatusGetResult> =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    });
    const newMock = makeMockSession({
      queryImpl: (): Promise<CoreExecutionStatusGetResult> =>
        Promise.resolve({ status: newStatus }),
    });

    let currentClient = oldMock.session.client;
    const lease: { state: 'active' | 'reconnecting' | 'released' | 'failed' } =
      { state: 'active' };
    const replaceableSession = {
      get client(): typeof currentClient {
        return currentClient;
      },
      lease,
    };

    const source = mod.createDaemonExecutionStatusSource({
      platform: 'darwin',
      readTimeoutMs: 2_000,
    });
    source.observe(replaceableSession);
    // Let openStream attach to the original client on the fast path.
    await Promise.resolve();
    await Promise.resolve();

    // Start an in-flight read on the original client.
    const oldPending = source.read();
    expect(oldMock.query).toHaveBeenCalledTimes(1);

    // Lease adopts a replacement client before the original client replies.
    currentClient = newMock.session.client;
    const freshRead = await source.read();
    expect(newMock.query).toHaveBeenCalledTimes(1);
    expect(freshRead).toEqual(newStatus);
    expect(source.current()).toEqual(newStatus);
    await expect(oldPending).resolves.toBeNull();

    // A late reply from the replaced client must not overwrite current status.
    resolveOld?.({ status: oldStatus });
    await Promise.resolve();
    await Promise.resolve();
    expect(source.current()).toEqual(newStatus);
    source.close();
  });

  it('unblocks stalled read waiters immediately on source.close()', async () => {
    const mod = await import('../daemon-execution-status');
    const { session } = makeMockSession({
      queryImpl: (): Promise<CoreExecutionStatusGetResult> =>
        new Promise(() => {}),
    });
    const source = mod.createDaemonExecutionStatusSource({
      platform: 'darwin',
      readTimeoutMs: 60_000,
    });
    source.observe(session);

    const stalled = source.read();
    source.close();
    await expect(stalled).resolves.toBeNull();
  });

  type StatusStreamFrame = CanopyClientStreamFrame<
    CoreExecutionStatusEventsItem,
    unknown
  >;

  const flushStatusMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  };

  const makeStreamingStatusSession = (): {
    readonly session: {
      readonly client: {
        readonly signal: AbortSignal;
        readonly openStream: jest.Mock<
          Promise<{
            close: () => void;
            onFrame: (
              listener: (frame: StatusStreamFrame) => void,
            ) => () => void;
          }>,
          []
        >;
        readonly query: jest.Mock<Promise<CoreExecutionStatusGetResult>, []>;
      };
      readonly lease: {
        state: 'active' | 'reconnecting' | 'failed' | 'released';
      };
    };
    readonly frameListeners: Set<(frame: StatusStreamFrame) => void>;
    readonly handleClose: jest.Mock<void, []>;
    readonly liveAbortListeners: () => number;
  } => {
    const controller = new AbortController();
    const addSpy = jest.spyOn(controller.signal, 'addEventListener');
    const removeSpy = jest.spyOn(controller.signal, 'removeEventListener');
    const frameListeners = new Set<(frame: StatusStreamFrame) => void>();
    const handleClose = jest.fn<void, []>();
    const openStream = jest.fn(() =>
      Promise.resolve({
        close: handleClose,
        onFrame: (listener: (frame: StatusStreamFrame) => void) => {
          frameListeners.add(listener);
          return (): void => {
            frameListeners.delete(listener);
          };
        },
      }),
    );
    const query = jest.fn(
      (): Promise<CoreExecutionStatusGetResult> => new Promise(() => {}),
    );
    const liveAbortListeners = (): number => {
      const removed = new Set(
        removeSpy.mock.calls
          .filter(([type]) => type === 'abort')
          .map(([, listener]) => listener),
      );
      return addSpy.mock.calls.filter(
        ([type, listener]) => type === 'abort' && !removed.has(listener),
      ).length;
    };
    return {
      session: {
        client: { signal: controller.signal, openStream, query },
        lease: { state: 'active' },
      },
      frameListeners,
      handleClose,
      liveAbortListeners,
    };
  };

  it('delivers the stream end frame to subscribers exactly once while the lease is reconnecting', async () => {
    const mod = await import('../daemon-execution-status');
    const source = mod.createDaemonExecutionStatusSource({
      platform: 'darwin',
    });
    const mock = makeStreamingStatusSession();
    source.observe(mock.session);
    await flushStatusMicrotasks();
    expect(mock.session.client.openStream).toHaveBeenCalledTimes(1);
    const [deliver] = Array.from(mock.frameListeners);
    expect(deliver).toBeDefined();

    const seen: (CoreExecutionStatus | null)[] = [];
    source.subscribe((next) => seen.push(next));
    const live = makeDaemonStatus({ cpuPercent: 12 });
    const cursor = { daemonEpoch: 'epoch-r208', sequence: 1 };
    deliver?.({ kind: 'item', cursor, item: { status: live } });
    expect(seen).toEqual([live]);

    // The lease starts reacquiring: items are not published, the end is.
    mock.session.lease.state = 'reconnecting';
    deliver?.({
      kind: 'item',
      cursor: { ...cursor, sequence: 2 },
      item: { status: makeDaemonStatus({ cpuPercent: 99 }) },
    });
    expect(seen).toEqual([live]);
    const end: StatusStreamFrame = {
      kind: 'end',
      cursor: { ...cursor, sequence: 3 },
      outcome: 'completed',
      error: null,
    };
    deliver?.(end);
    expect(seen).toEqual([live, null]);
    expect(source.current()).toBeNull();
    expect(mock.handleClose).toHaveBeenCalledTimes(1);
    expect(mock.frameListeners.size).toBe(0);
    expect(mock.liveAbortListeners()).toBe(0);

    // A repeated end frame is not delivered again, and the ended connection
    // is not reopened once the lease is active again.
    deliver?.(end);
    expect(seen).toEqual([live, null]);
    mock.session.lease.state = 'active';
    source.reattach();
    await flushStatusMicrotasks();
    expect(mock.session.client.openStream).toHaveBeenCalledTimes(1);
    source.close();
  });

  it('detaching a stale stream opens one replacement and close() reopens nothing and leaves no listeners', async () => {
    const mod = await import('../daemon-execution-status');
    const source = mod.createDaemonExecutionStatusSource({
      platform: 'darwin',
    });
    const first = makeStreamingStatusSession();
    const second = makeStreamingStatusSession();
    source.observe(first.session);
    source.observe(second.session);
    await flushStatusMicrotasks();
    expect(first.session.client.openStream).toHaveBeenCalledTimes(1);
    expect(second.session.client.openStream).not.toHaveBeenCalled();

    // The attached lease goes stale without its connection aborting; the
    // detach must not reopen a stream behind the caller's own reattach.
    first.session.lease.state = 'reconnecting';
    source.reattach();
    await flushStatusMicrotasks();
    expect(first.handleClose).toHaveBeenCalledTimes(1);
    expect(first.frameListeners.size).toBe(0);
    expect(first.liveAbortListeners()).toBe(0);
    expect(second.session.client.openStream).toHaveBeenCalledTimes(1);
    expect(second.frameListeners.size).toBe(1);
    expect(second.liveAbortListeners()).toBe(1);

    source.close();
    first.session.lease.state = 'active';
    source.reattach();
    source.observe(first.session);
    await flushStatusMicrotasks();
    expect(first.session.client.openStream).toHaveBeenCalledTimes(1);
    expect(second.session.client.openStream).toHaveBeenCalledTimes(1);
    expect(second.handleClose).toHaveBeenCalledTimes(1);
    expect(first.frameListeners.size + second.frameListeners.size).toBe(0);
    expect(first.liveAbortListeners() + second.liveAbortListeners()).toBe(0);
  });

  it('merges a fresh daemon core.execution.status.get read through createCoreExecutionAdapter', async () => {
    const { ExecutionAccounting } =
      await import('@canopy/core-runtime/execution/accounting');
    const { createCoreExecutionAdapter } =
      await import('../core-execution-adapter');
    const mod = await import('../daemon-execution-status');

    const accounting = new ExecutionAccounting<ResourceMetadata>({
      rootPid: process.pid,
      readProcessTable: (): Promise<PlatformProcessTable> =>
        Promise.resolve({
          kind: 'sampled',
          rows: new Map([
            [
              process.pid,
              {
                pid: process.pid,
                ppid: process.ppid,
                pgid: process.pid,
                cpuPercent: 1.5,
                memoryRssBytes: 50 * 1024 * 1024,
                command: 'electron-main',
              },
            ],
          ]),
        }),
      limits: (): {
        maxActive: Record<string, never>;
        memoryGuardEnabled: boolean;
        warningMemoryBytes: number;
        criticalMemoryBytes: number;
      } => ({
        maxActive: {},
        memoryGuardEnabled: false,
        warningMemoryBytes: 2 * 1024 * 1024 * 1024,
        criticalMemoryBytes: 4 * 1024 * 1024 * 1024,
      }),
      productName: 'Canopy',
      groupLabel: (id): string => id,
      executionIdOf: (): undefined => undefined,
    });
    await accounting.sample();

    const daemonStatus = makeDaemonStatus();
    const { session, query } = makeMockSession({
      queryImpl: (): Promise<CoreExecutionStatusGetResult> =>
        Promise.resolve({ status: daemonStatus }),
    });
    const source = mod.createDaemonExecutionStatusSource({
      platform: 'darwin',
    });
    source.observe(session);

    const adapter = createCoreExecutionAdapter(
      () => Promise.resolve(accounting),
      () => source,
    );
    const result = await adapter.queries['core.execution.status.get'](
      {},
      {
        requestId: 'r208-test-req-1',
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'test-window',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.execution.read'],
        },
        metadata: {},
        signal: new AbortController().signal,
      },
    );

    expect(query).toHaveBeenCalledTimes(1);
    const terminalGroup = result.status.groups.find((g) => g.id === 'terminal');
    expect(terminalGroup?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'daemon:terminal-host:1',
          pid: 99_401,
          label: 'Terminal host',
        }),
      ]),
    );
    source.close();
    accounting.dispose();
  });

  it('updates ResourceMonitorService.snapshotFor memory-guard blocked flags immediately from fresh daemon status', async () => {
    const daemonStatusMod = await import('../daemon-execution-status');
    const perfLimits = await import('../../lib/performance-limits');
    const accountingMod = await import('../../execution-accounting');
    const monitorMod = await import('../../resource-monitor');

    const localSource = daemonStatusMod.createDaemonExecutionStatusSource({
      platform: 'darwin',
    });
    const highMemBytes = 5 * 1024 * 1024 * 1024;
    const highMemDaemon = makeDaemonStatus({
      memoryRssBytes: highMemBytes,
      groups: [
        {
          id: 'terminal',
          label: 'Terminals',
          cpuPercent: 4.5,
          memoryRssBytes: highMemBytes,
          processCount: 1,
          items: [
            {
              id: 'terminal-host:critical',
              kind: 'terminal',
              groupId: 'terminal',
              label: 'Terminal host',
              pid: 99_402,
              cpuPercent: 4.5,
              memoryRssBytes: highMemBytes,
              processCount: 1,
              status: 'running',
              metadataType: 'generic',
            },
          ],
        },
      ],
    });
    const { session } = makeMockSession({
      queryImpl: (): Promise<CoreExecutionStatusGetResult> =>
        Promise.resolve({ status: highMemDaemon }),
    });
    localSource.observe(session);

    const statusSpy = jest
      .spyOn(daemonStatusMod, 'getDaemonExecutionStatus')
      .mockReturnValue(localSource);
    try {
      perfLimits.updatePerformanceLimits({
        maxActiveChatTurns: 4,
        maxActivePipelineExecutions: 2,
        memoryPressureGuardEnabled: true,
        bypassCodexAppServerIdleTimeoutUnderCriticalPressure: false,
        memoryPressureWarningThresholdBytes: 2 * 1024 * 1024 * 1024,
        memoryPressureCriticalThresholdBytes: 4 * 1024 * 1024 * 1024,
      });
      monitorMod.disposeResourceMonitorService();
      const accounting = accountingMod.getExecutionAccounting();
      const monitor = monitorMod.getResourceMonitorService();
      monitor.start(() => null);
      const baseline = await accounting.sample();
      const before = monitor.snapshotFor(baseline);
      expect(before.guards.chatTurns.blocked).toBe(false);
      expect(before.guards.pipelines.blocked).toBe(false);

      // Fresh on-demand daemon read pushes combined memory above critical.
      await localSource.read();
      // Immediately project without waiting for the async reproject chain.
      const immediate = monitor.snapshotFor(baseline);
      expect(immediate.pressure.level).toBe('critical');
      expect(immediate.guards.chatTurns.blocked).toBe(true);
      expect(immediate.guards.pipelines.blocked).toBe(true);
    } finally {
      statusSpy.mockRestore();
      monitorMod.disposeResourceMonitorService();
      perfLimits.resetPerformanceLimitsForTests();
      localSource.close();
    }
  });

  it('recomputes memory-guard blocked flags when fresh daemon status arrives during applyCoreSample overlay await', async () => {
    const daemonStatusMod = await import('../daemon-execution-status');
    const perfLimits = await import('../../lib/performance-limits');
    const accountingMod = await import('../../execution-accounting');
    const { ResourceMonitorService } =
      await import('../../resource-monitor/service');

    const localSource = daemonStatusMod.createDaemonExecutionStatusSource({
      platform: 'darwin',
    });
    const highMemBytes = 5 * 1024 * 1024 * 1024;
    const highMemDaemon = makeDaemonStatus({
      memoryRssBytes: highMemBytes,
      groups: [
        {
          id: 'terminal',
          label: 'Terminals',
          cpuPercent: 4.5,
          memoryRssBytes: highMemBytes,
          processCount: 1,
          items: [
            {
              id: 'terminal-host:interleaved-critical',
              kind: 'terminal',
              groupId: 'terminal',
              label: 'Terminal host',
              pid: 99_403,
              cpuPercent: 4.5,
              memoryRssBytes: highMemBytes,
              processCount: 1,
              status: 'running',
              metadataType: 'generic',
            },
          ],
        },
      ],
    });
    const { session } = makeMockSession({
      queryImpl: (): Promise<CoreExecutionStatusGetResult> =>
        Promise.resolve({ status: highMemDaemon }),
    });
    localSource.observe(session);

    let signalOverlayStarted: (() => void) | undefined;
    const overlayStarted = new Promise<void>((resolve) => {
      signalOverlayStarted = resolve;
    });
    let resolveOverlay:
      | ((pools: {
          activeConnections: number;
          liveProcesses: number;
          activeTurns: number;
        }) => void)
      | undefined;
    const overlayGate = new Promise<{
      activeConnections: number;
      liveProcesses: number;
      activeTurns: number;
    }>((resolve) => {
      resolveOverlay = resolve;
    });

    const statusSpy = jest
      .spyOn(daemonStatusMod, 'getDaemonExecutionStatus')
      .mockReturnValue(localSource);
    const monitor = new ResourceMonitorService({
      readCodexPoolSummary: (): Promise<{
        activeConnections: number;
        liveProcesses: number;
        activeTurns: number;
      }> => {
        signalOverlayStarted?.();
        return overlayGate;
      },
    });
    try {
      perfLimits.updatePerformanceLimits({
        maxActiveChatTurns: 4,
        maxActivePipelineExecutions: 2,
        memoryPressureGuardEnabled: true,
        bypassCodexAppServerIdleTimeoutUnderCriticalPressure: false,
        memoryPressureWarningThresholdBytes: 2 * 1024 * 1024 * 1024,
        memoryPressureCriticalThresholdBytes: 4 * 1024 * 1024 * 1024,
      });
      monitor.start(() => null);
      // 1. Start a periodic sample while daemonStatus is still null; it pauses
      //    inside applyCoreSample on the desktop overlay await.
      const samplePromise = monitor.sampleNow();
      await overlayStarted;

      // 2. While applyCoreSample is suspended on the overlay await, an on-demand
      //    daemon.read() arrives with critical memory pressure.
      await localSource.read();

      // 3. Resume applyCoreSample so it commits its projected snapshot.
      resolveOverlay?.({
        activeConnections: 0,
        liveProcesses: 0,
        activeTurns: 0,
      });
      const committed = await samplePromise;
      expect(committed.pressure.level).toBe('critical');
      expect(committed.guards.chatTurns.blocked).toBe(true);
      expect(committed.guards.pipelines.blocked).toBe(true);

      // 4. Cached snapshotFor must also agree with live critical pressure.
      const cached = monitor.snapshotFor(
        accountingMod.getExecutionAccounting().getSnapshot(),
      );
      expect(cached.pressure.level).toBe('critical');
      expect(cached.guards.chatTurns.blocked).toBe(true);
      expect(cached.guards.pipelines.blocked).toBe(true);
    } finally {
      statusSpy.mockRestore();
      monitor.dispose();
      perfLimits.resetPerformanceLimitsForTests();
      localSource.close();
    }
  });

  describe('real core-daemon socket round-trip', () => {
    let tornDown = false;
    let activeClient: { close(): Promise<unknown> } | null = null;
    let activeClientPromise: Promise<{ close(): Promise<unknown> }> | null =
      null;
    let activeDaemon: Awaited<ReturnType<typeof startCanopyDaemon>> | null =
      null;
    let activeDaemonPromise: ReturnType<typeof startCanopyDaemon> | null = null;
    let activeRoot: string | null = null;

    beforeEach(() => {
      tornDown = false;
    });

    afterEach(async () => {
      tornDown = true;
      const client = activeClient;
      const clientPromise = activeClientPromise;
      const daemon = activeDaemon;
      const daemonPromise = activeDaemonPromise;
      const root = activeRoot;
      activeClient = null;
      activeClientPromise = null;
      activeDaemon = null;
      activeDaemonPromise = null;
      activeRoot = null;
      if (client) {
        await client.close().catch(() => undefined);
      } else if (clientPromise) {
        void clientPromise
          .then((lateClient) => lateClient.close().catch(() => undefined))
          .catch(() => undefined);
      }
      if (daemon) {
        await daemon.stop('test').catch(() => undefined);
      } else if (daemonPromise) {
        void daemonPromise
          .then(async (lateDaemon) => {
            await lateDaemon.stop('test').catch(() => undefined);
            if (root) {
              await rmAsync(root, { recursive: true, force: true }).catch(
                () => undefined,
              );
            }
          })
          .catch(() => undefined);
      }
      if (root) {
        await rmAsync(root, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    });

    it('round-trips core.execution.status.get against a real core-daemon using ELECTRON_DAEMON_DEFINITIONS', async () => {
      const root = await realpathAsync(
        await mkdtempAsync(join(tmpdir(), 'canopy-r208-exec-status-')),
      );
      activeRoot = root;
      const ownerSecret = randomBytes(32);
      const daemonPromise = startCanopyDaemon({
        dataRoot: root,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(root, 'secure'),
        coworkManagedDirName: '.canopy',
        environment: process.env,
        ownerSecret,
        scripts: true,
      });
      activeDaemonPromise = daemonPromise;
      const daemon = await daemonPromise;
      if (tornDown) {
        await daemon.stop('test').catch(() => undefined);
        return;
      }
      activeDaemon = daemon;
      activeDaemonPromise = null;
      const dataRootHash = createHash('sha256').update(root).digest('hex');
      const secret = await readFileAsync(daemon.descriptor.tokenRef, 'utf8');
      const clientPromise = connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: daemon.descriptor.endpoint.path,
          auth: { secret, dataRootHash },
        },
        clientName: 'r208-execution-status-test',
        clientVersion: '0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
      });
      activeClientPromise = clientPromise;
      const client = await clientPromise;
      if (tornDown) {
        await client.close().catch(() => undefined);
        return;
      }
      activeClient = client;
      activeClientPromise = null;
      await client.instruction('core.client.lease.acquire', {
        clientInstanceId: 'r208-peer',
        interfaceKind: 'desktop',
        label: 'R208 Execution Status',
        interactive: false,
        foreground: false,
        renewalIntervalMs: 1_000,
        _meta: { idempotencyKey: 'r208-lease-1' },
      });
      expect(
        client.manifest.has('operations', 'core.execution.status.get'),
      ).toBe(true);
      // Isolate the socket query from the events stream so a stream frame
      // cannot satisfy the read assertion.
      const querySpy = jest.spyOn(client, 'query');
      const silentStreamClient = {
        signal: client.signal,
        manifest: client.manifest,
        query: (
          name: 'core.execution.status.get',
          params: Record<string, never>,
          options?: {
            readonly metadata?: { readonly deadlineAt?: string };
            readonly signal?: AbortSignal;
          },
        ): Promise<CoreExecutionStatusGetResult> =>
          client.query(name, params, options),
        openStream: (): Promise<{
          close: () => void;
          onFrame: () => () => void;
          done: Promise<void>;
        }> =>
          Promise.resolve({
            close: (): void => undefined,
            onFrame: (): (() => void) => (): void => undefined,
            done: Promise.resolve(),
          }),
      };
      const mod = await import('../daemon-execution-status');
      const source = mod.createDaemonExecutionStatusSource({
        platform: 'darwin',
      });
      source.observe({
        client: silentStreamClient,
        lease: { state: 'active' },
      });
      expect(source.current()).toBeNull();
      const status = await source.read();
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(querySpy.mock.calls[0]?.[0]).toBe('core.execution.status.get');
      const sentDeadline = querySpy.mock.calls[0]?.[2]?.metadata?.deadlineAt;
      expect(typeof sentDeadline).toBe('string');
      expect(status).not.toBeNull();
      expect(typeof status?.sampledAt).toBe('string');
      expect(status?.families.script.active).toBe(0);
      expect(source.current()).toEqual(status);
      source.close();
    }, 30_000);
  });
});

// CAN-9910: desktop worktree pipeline and execution read routes.
registerPipelineWorktreeReadsDesktopSuite();
// CAN-9910 W611: the Automations page routes through core-daemon.
registerAutomationManageDesktopSuite();

// CAN-9910: desktop worktree summary write routes on core-daemon.
registerSummaryRouteDesktopSuite();

// CAN-9910: the share pickers and cloud runs availability on core-daemon.
registerPipelineShareTargetsDesktopSuite();
