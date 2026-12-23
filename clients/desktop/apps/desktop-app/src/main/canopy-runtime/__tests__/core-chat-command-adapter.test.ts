import { setChatStateCommandPort } from '../../ipc/chat-state';
import type * as ArchiveBookkeeping from '../../lib/chat-archive-bookkeeping';
import type * as SchedulePolicy from '../../automations/schedule-mutation-policy';
import type * as SendLaunchModule from '../daemon-chat-send-launch';
import { createDesktopRuntime } from '../desktop-runtime';
import { registerDaemonChatSessionsRouteSuite } from './daemon-chat-sessions-route-suite';
import { registerDaemonBuiltinGhChatRouteSuite } from './daemon-builtin-gh-chat-route-suite';
import { registerDaemonHostSendRouteSuite } from './daemon-host-send-route-suite';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type {
  ChatCommand,
  ChatCommandRequest,
  ChatCommandResult,
  ChatStateCommandPort,
  ChatCommandEnvelope,
  ChatCommandExecutionOptions,
  ChatStateSnapshot,
} from '@canopy/desktop-shared/types';
import type { DispatchChatCommandOptions } from '../core-chat-command-adapter';
import type { RendererRelayEvent } from '../renderer-relay/relay';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  CoreChatCreateParamsSchema,
  CoreChatLifecycleResultSchema,
  CoreChatUpdateParamsSchema,
  chatSendCommandId,
  chatTurnLaunchRequestId,
} from '@canopy/protocol/canopy-core';
import { CHAT_SEND_STEERED_REASON } from '@canopy/protocol/remote-control/shell/input-delivery';
import { listFileTreeRoots } from '../../services/files-service';
import {
  canopyUnavailableError,
  canopyCancelledError,
  CanopyOperationError,
  createRuntimeProfileGraph,
  defineRuntimeModule,
  type CanopyDispatcherInstructionParamsInput,
} from '@canopy/core-runtime';
import {
  CHAT_COMMAND_ROUTES,
  createCoreChatCommandAdapter,
  createChatCommandDispatchOptions,
  dispatchChatCommandForLegacyIpc,
  dispatchTrustedChatCommand,
  getOutOfRootChatPathFallthroughCount,
  getIncompatibleLegacyChatPayloadFallthroughCount,
  getUnsupportedChatHostPathFallthroughCount,
} from '../core-chat-command-adapter';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { remoteBridgeCaller } from '../desktop-ipc-caller';
import type { DesktopInstructionDefinitions } from '../desktop-instruction-definitions';
import {
  createChatArchiveEffects,
  withChatArchiveEffects,
  type ChatArchiveBookkeepingPort,
  type ChatArchiveCommandAdapter,
  type ChatArchiveHostPorts,
  type CoreChatArchiveEffects,
} from '@canopy/core-runtime/node/chat/archive-effects';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  CanopyInstructionResult,
  CoreChatQueueSnapshotGetResult,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { ChatScopeGuard } from '../daemon-chat-route';
import { ChatCommandKeyFingerprints } from '../chat-command-key-fingerprints';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { setChatLifecycleDaemonProbe } from '../core-chat-command-adapter';
import {
  chatLifecycleRoutesToDaemon,
  DAEMON_CHAT_LIFECYCLE_PLATFORMS,
  DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS,
  DAEMON_CHAT_LIFECYCLE_ROUTED_UPDATE_ACTIONS,
  daemonRoutedLifecycle,
  daemonChatLifecycleWrites,
  type DaemonChatLifecycleWrites,
} from '../daemon-chat-lifecycle-route';
import { routeChatLifecycleInstructions } from '../daemon-chat-lifecycle-instructions-route';
import type { ElectronDaemonClient } from '../electron-daemon-host';
import { duplexPair } from 'node:stream';
import { createCanopyClient } from '@canopy/core-client';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import { serveCanopyControlStream } from '@canopy/core-runtime/node';
import type * as StandaloneChatService from '../../services/standalone-chat-service';
import type * as LaunchRoute from '../daemon-chat-turn-launch-route';
import * as AgentHostRouteSelector from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  assertChatPairingAuthorized,
  ChatSendAuthorizationRevokedError,
} from '../../services/chat-dispatch-authorization';

jest.mock('../../services/files-service', () => ({
  listFileTreeRoots: jest.fn(),
}));

beforeAll(() => {
  // Isolate the chat hosts, but share both read-only schema entry points.
  // Rebuilding the catalog for every route fixture exhausts the Jest heap.
  const protocol = jest.requireActual<object>('@canopy/protocol/canopy-core');
  const core = jest.requireActual<object>('@canopy/protocol/canopy-core/core');
  jest.doMock('@canopy/protocol/canopy-core', () => protocol);
  jest.doMock('@canopy/protocol/canopy-core/core', () => core);
});

const grants: 'core.chat.write'[] = ['core.chat.write'];
const caller = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'test',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop' as const,
  grants,
};

function makePort(): {
  port: ChatStateCommandPort;
  command: jest.Mock<Promise<ChatCommandResult>, [ChatCommandRequest]>;
} {
  const command = jest.fn(
    (request: ChatCommandRequest): Promise<ChatCommandResult> =>
      Promise.resolve({
        commandId: request.commandId,
        revision: 7,
        outcome: 'applied' as const,
        entityId: 'tab',
      }),
  );
  const port: ChatStateCommandPort = {
    command,
    getState: jest.fn(),
    getTranscriptPage: jest.fn(),
    readVisual: jest.fn(),
    readToolOutput: jest.fn(),
    searchTranscript: jest.fn(),
    subscribe: jest.fn(() => () => undefined),
  };
  return { port, command };
}

describe('core chat command router', () => {
  let fixtureRoot: string;
  let repoRoot: string;

  beforeAll(async () => {
    fixtureRoot = await mkdtemp(join(tmpdir(), 'canopy-chat-router-'));
    repoRoot = join(fixtureRoot, 'repo');
    await mkdir(repoRoot);
  });

  afterAll(async () => {
    await rm(fixtureRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    jest.mocked(listFileTreeRoots).mockResolvedValue({
      roots: [
        {
          repoId: 'root',
          repoName: 'Root',
          absolutePath: repoRoot,
          rootKind: 'git-repo',
        },
      ],
    });
  });

  it('routes each lifecycle family to its named instruction', () => {
    expect(Object.keys(CHAT_COMMAND_ROUTES).sort()).toEqual([
      'chat.activate_tab',
      'chat.archive_tab',
      'chat.cancel_queued_message',
      'chat.close_tab',
      'chat.close_tabs',
      'chat.commit_terminal_initial_prompt',
      'chat.create_file_tab',
      'chat.create_tab',
      'chat.dismiss_attention',
      'chat.edit_queued_message',
      'chat.force_queued_message',
      'chat.fork_tab',
      'chat.input_delivery_action',
      'chat.mark_all_archives_read',
      'chat.mark_archive_read',
      'chat.mark_read',
      'chat.mark_unread',
      'chat.move_queued_message',
      'chat.patch_tab_settings',
      'chat.reject_plan_implementation_delivery',
      'chat.reorder_tabs',
      'chat.restore_archive',
      'chat.send_message',
      'chat.set_approval_mode',
      'chat.set_model',
      'chat.set_queued_message_edit_lock',
      'chat.steer_queued_message',
    ]);
    expect(
      CHAT_COMMAND_ROUTES['chat.set_queued_message_edit_lock']?.instruction,
    ).toBe('core.chat.queue.entry.update');
    expect(CHAT_COMMAND_ROUTES['chat.set_approval_mode']?.instruction).toBe(
      'core.chat.update',
    );
    expect(CHAT_COMMAND_ROUTES['chat.create_tab']?.instruction).toBe(
      'core.chat.create',
    );
    expect(CHAT_COMMAND_ROUTES['chat.patch_tab_settings']?.instruction).toBe(
      'core.chat.update',
    );
    expect(CHAT_COMMAND_ROUTES['chat.archive_tab']?.instruction).toBe(
      'core.chat.archive',
    );
    expect(CHAT_COMMAND_ROUTES['chat.close_tabs']?.instruction).toBe(
      'core.chat.delete',
    );
    expect(CHAT_COMMAND_ROUTES['chat.fork_tab']?.instruction).toBe(
      'core.chat.fork',
    );
    expect(CHAT_COMMAND_ROUTES['chat.input_delivery_action']?.instruction).toBe(
      'core.chat.inputDelivery.action',
    );
  });

  it('accepts additive JSON receipt fields', () => {
    expect(
      CoreChatLifecycleResultSchema.parse({
        commandId: 'command',
        revision: 1,
        outcome: 'applied',
        futureField: { value: true },
      }),
    ).toHaveProperty('futureField', { value: true });
  });

  it.each<{
    command: ChatCommand;
    instructionName:
      | 'core.chat.archive'
      | 'core.chat.delete'
      | 'core.chat.fork';
  }>([
    {
      command: { type: 'chat.archive_tab', tabId: 'tab' },
      instructionName: 'core.chat.archive',
    },
    {
      command: { type: 'chat.restore_archive', archiveEntryId: 'archive' },
      instructionName: 'core.chat.archive',
    },
    {
      command: { type: 'chat.close_tab', tabId: 'tab', mode: 'archive' },
      instructionName: 'core.chat.delete',
    },
    {
      command: {
        type: 'chat.close_tabs',
        targets: [{ tabId: 'tab', mode: 'discard_empty' }],
        replacementTabId: 'starter',
      },
      instructionName: 'core.chat.delete',
    },
    {
      command: {
        type: 'chat.fork_tab',
        sourceTabId: 'tab',
        targetTabId: 'fork',
        atMessageId: 'message',
      },
      instructionName: 'core.chat.fork',
    },
  ])(
    'routes $command.type through $instructionName with its receipt',
    async ({ command: action, instructionName }) => {
      const { port, command } = makePort();
      const adapter = createCoreChatCommandAdapter(() => port);
      const request: ChatCommandRequest = {
        schemaVersion: 1,
        commandId: 'lifecycle',
        projectId: 'project',
        worktreeId: 'worktree',
        expectedRevision: 2,
        command: action,
      };
      const result = await dispatchTrustedChatCommand(request, {
        port,
        caller,
        instruction: async (name, params) => {
          expect(name).toBe(instructionName);
          return adapter.instructions[instructionName](params);
        },
      });
      expect(command).toHaveBeenCalledWith(request);
      expect(result).toMatchObject({
        commandId: request.commandId,
        revision: 7,
        outcome: 'applied',
      });
    },
  );

  it('refuses the capability-state revision before any effect (CAN-6092)', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    await expect(
      adapter.instructions['core.chat.update']({
        projectId: 'project',
        worktreeId: 'worktree',
        commandId: 'save',
        revision: 2,
        action: {
          type: 'chat.patch_tab_settings',
          tabId: 'tab',
          patch: { pluginSelections: {} },
        },
        _meta: { idempotencyKey: 'save' },
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { unsupported: ['revision'], reason: 'unserved' },
      },
    });
    expect(command).not.toHaveBeenCalled();
  });

  it.each([
    [{ revision: 2 }, {}, 'revision'],
    [{}, { sidebarItemGroupId: 'grp-work' }, 'action.sidebarItemGroupId'],
    [{}, { modelSelectionMode: 'auto' }, 'action.modelSelectionMode'],
    [{}, { cloudWorktreeId: 'row-1' }, 'action.cloudWorktreeId'],
    [
      {},
      { modelConfig: { thinkingLevel: null } },
      'action.modelConfig.thinkingLevel',
    ],
  ])(
    "refuses the web core's create revision 2 field %# before any effect (CAN-6924)",
    async (extra, fields, unsupported) => {
      const { port, command } = makePort();
      const adapter = createCoreChatCommandAdapter(() => port);
      await expect(
        adapter.instructions['core.chat.create']({
          projectId: 'project',
          worktreeId: 'worktree',
          commandId: 'create',
          action: { type: 'chat.create_tab', tabId: 'tab', ...fields },
          _meta: { idempotencyKey: 'create' },
          ...extra,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: { unsupported: [unsupported], reason: 'unserved' },
        },
      });
      expect(command).not.toHaveBeenCalled();
    },
  );

  it("refuses the web core's tab-scoped close revision 2 before any effect (CAN-6924)", async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    await expect(
      adapter.instructions['core.chat.delete']({
        projectId: 'project',
        worktreeId: 'worktree',
        commandId: 'close',
        revision: 2,
        action: {
          type: 'chat.close_tab',
          tabId: 'tab',
          mode: 'archive',
          scope: 'tab',
        },
        _meta: { idempotencyKey: 'close' },
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { unsupported: ['revision'], reason: 'unserved' },
      },
    });
    expect(command).not.toHaveBeenCalled();
  });

  it("refuses the web core's fork revision 2 before any effect (CAN-6924)", async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    await expect(
      adapter.instructions['core.chat.fork']({
        projectId: 'project',
        worktreeId: 'worktree',
        commandId: 'fork',
        revision: 2,
        action: {
          type: 'chat.fork_tab',
          sourceTabId: 'tab',
          targetTabId: 'tab-2',
        },
        _meta: { idempotencyKey: 'fork' },
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { unsupported: ['revision'], reason: 'unserved' },
      },
    });
    expect(command).not.toHaveBeenCalled();
  });

  it.each([
    [
      'action.cloneMode',
      { cloneMode: 'in-place', sourceSdkSessionId: 'ended' },
    ],
    ['action.fastMode', { fastMode: true }],
  ])(
    'refuses a cloud continue field (%s) before any effect (CAN-6106)',
    async (field, extra) => {
      const { port, command } = makePort();
      const adapter = createCoreChatCommandAdapter(() => port);
      await expect(
        adapter.instructions['core.chat.fork']({
          projectId: 'project',
          worktreeId: 'worktree',
          commandId: 'continue',
          action: {
            type: 'chat.fork_tab',
            sourceTabId: 'tab',
            targetTabId: 'tab',
            ...extra,
          },
          _meta: { idempotencyKey: 'continue' },
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: { unsupported: [field], reason: 'unserved' },
        },
      });
      expect(command).not.toHaveBeenCalled();
    },
  );

  it('preserves the command envelope, CAS fields, and result', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'command',
      projectId: 'project',
      worktreeId: 'worktree',
      expectedRevision: 6,
      expectedTabRevision: 5,
      command: {
        type: 'chat.patch_tab_settings',
        tabId: 'tab',
        patch: { unread: false },
      },
    };
    const result = await dispatchTrustedChatCommand(request, {
      port,
      caller,
      instruction: async (name, params) => {
        expect(name).toBe('core.chat.update');
        expect(
          CoreChatUpdateParamsSchema.parse(params)._meta.idempotencyKey,
        ).toBe(request.commandId);
        return adapter.instructions['core.chat.update'](params);
      },
    });
    expect(command).toHaveBeenCalledWith(request);
    expect(result).toEqual({
      commandId: 'command',
      revision: 7,
      outcome: 'applied',
      entityId: 'tab',
    });
  });

  it('preserves trusted creation authorization through canonical dispatcher admission', async () => {
    const { port, command } = makePort();
    setChatStateCommandPort(port);
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    const canCommitCreate = jest.fn(() => false);
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'paired-create',
      projectId: 'project',
      worktreeId: 'worktree',
      command: { type: 'chat.create_tab', tabId: 'tab' },
    };
    try {
      await dispatchTrustedChatCommand(request, {
        ...createChatCommandDispatchOptions(port, runtime, caller),
        executionOptions: { canCommitCreate },
      });
      expect(command).toHaveBeenCalledWith(request, { canCommitCreate });
    } finally {
      await runtime.shutdown();
      setChatStateCommandPort(null);
    }
  });

  it('routes pending plan delivery rejection through core.chat.update to the canonical command port', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'delivery-rejection',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.reject_plan_implementation_delivery',
        chatId: 'tab',
        userMessageId: 'implementation-1',
      },
    };
    const instruction = jest.fn(async (name: string, params: unknown) => {
      expect(name).toBe('core.chat.update');
      expect(CoreChatUpdateParamsSchema.parse(params).action).toEqual(
        request.command,
      );
      return adapter.instructions['core.chat.update'](params);
    });
    await dispatchTrustedChatCommand(request, { port, caller, instruction });
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(command).toHaveBeenCalledWith(request);
  });

  it('keeps unrouted chat:command IPC commands on the command port', async () => {
    const { port, command } = makePort();
    const instruction = jest.fn();
    const request = {
      schemaVersion: 1,
      commandId: 'command',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.dismiss_question',
        chatId: 'tab',
        questionId: 'question',
      },
    };
    await dispatchChatCommandForLegacyIpc(request, {
      port,
      caller,
      instruction,
    });
    expect(command).toHaveBeenCalledWith(request);
    expect(instruction).not.toHaveBeenCalled();
  });

  it('uses a portable file reference for a contained file tab', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'create-file',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.create_file_tab',
        tabId: 'file',
        filePath: join(repoRoot, 'src/file.ts'),
        activate: false,
      },
    };
    await dispatchTrustedChatCommand(request, {
      port,
      caller,
      instruction: async (name, params) => {
        expect(name).toBe('core.chat.create');
        const canonical = JSON.stringify(params);
        expect(canonical).not.toContain(repoRoot);
        expect(canonical).toContain('"fileRootId":"root"');
        expect(canonical).toContain('"relativePath":"src/file.ts"');
        expect(canonical).toContain('"activate":false');
        return adapter.instructions['core.chat.create'](params);
      },
    });
    expect(command).toHaveBeenCalledWith(request);
  });

  it('admits a file-tab command before a later activation in the same scope', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    let releaseRoots: (() => void) | undefined;
    jest.mocked(listFileTreeRoots).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseRoots = (): void =>
            resolve({
              roots: [
                {
                  repoId: 'root',
                  repoName: 'Root',
                  absolutePath: repoRoot,
                  rootKind: 'git-repo',
                },
              ],
            });
        }),
    );
    const options: DispatchChatCommandOptions = {
      port,
      caller,
      instruction: (name, params): Promise<unknown> => {
        if (name !== 'core.chat.create' && name !== 'core.chat.update') {
          throw new Error(`Unexpected chat instruction: ${name}`);
        }
        return adapter.instructions[name](params);
      },
    };
    const first = dispatchTrustedChatCommand(
      {
        schemaVersion: 1,
        commandId: 'create',
        projectId: 'project',
        worktreeId: 'worktree',
        command: {
          type: 'chat.create_file_tab',
          tabId: 'file',
          filePath: join(repoRoot, 'a.ts'),
        },
      },
      options,
    );
    const second = dispatchTrustedChatCommand(
      {
        schemaVersion: 1,
        commandId: 'activate',
        projectId: 'project',
        worktreeId: 'worktree',
        command: { type: 'chat.activate_tab', tabId: 'file' },
      },
      options,
    );
    releaseRoots?.();
    await Promise.all([first, second]);
    expect(command.mock.calls.map(([request]) => request.command.type)).toEqual(
      ['chat.create_file_tab', 'chat.activate_tab'],
    );
  });

  it('admits a file-tab command before a later message in the same scope', async () => {
    const { port, command } = makePort();
    setChatStateCommandPort(port);
    const runtime = createDesktopRuntime({
      chatCommandPort: port,
      chatMessagingRoute: { route: () => 'in_process' },
    });
    let releaseRoots: (() => void) | undefined;
    jest.mocked(listFileTreeRoots).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseRoots = (): void =>
            resolve({
              roots: [
                {
                  repoId: 'root',
                  repoName: 'Root',
                  absolutePath: repoRoot,
                  rootKind: 'git-repo',
                },
              ],
            });
        }),
    );
    const options = createChatCommandDispatchOptions(port, runtime, caller);
    const first = dispatchTrustedChatCommand(
      {
        schemaVersion: 1,
        commandId: 'create',
        projectId: 'project',
        worktreeId: 'worktree',
        command: {
          type: 'chat.create_file_tab',
          tabId: 'file',
          filePath: join(repoRoot, 'a.ts'),
        },
      },
      options,
    );
    const second = dispatchTrustedChatCommand(
      {
        schemaVersion: 1,
        commandId: 'activate',
        projectId: 'project',
        worktreeId: 'worktree',
        command: {
          type: 'chat.send_message',
          chatId: 'file',
          userMessageId: 'message',
          text: 'Hello',
        },
      },
      options,
    );
    releaseRoots?.();
    await Promise.all([first, second]);
    expect(command.mock.calls.map(([request]) => request.command.type)).toEqual(
      ['chat.create_file_tab', 'chat.send_message'],
    );
    await runtime.shutdown();
    setChatStateCommandPort(null);
  });

  it('does not hold the scope while an earlier port command is still running', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    let finishSteer: (() => void) | undefined;
    let finishActivate: (() => void) | undefined;
    command
      .mockImplementationOnce(
        (request) =>
          new Promise((resolve) => {
            finishSteer = (): void =>
              resolve({
                commandId: request.commandId,
                revision: 7,
                outcome: 'applied',
              });
          }),
      )
      .mockImplementationOnce(
        (request) =>
          new Promise((resolve) => {
            finishActivate = (): void =>
              resolve({
                commandId: request.commandId,
                revision: 8,
                outcome: 'applied',
              });
          }),
      );
    const options: DispatchChatCommandOptions = {
      port,
      caller,
      instruction: (name, params): Promise<unknown> => {
        if (name !== 'core.chat.create' && name !== 'core.chat.update') {
          throw new Error(`Unexpected chat instruction: ${name}`);
        }
        return adapter.instructions[name](params);
      },
    };
    const scope = { projectId: 'project', worktreeId: 'worktree' };
    const steer = dispatchTrustedChatCommand(
      {
        schemaVersion: 1,
        commandId: 'steer',
        ...scope,
        command: {
          type: 'chat.dismiss_question',
          chatId: 'tab',
          questionId: 'question',
        },
      },
      options,
    );
    const activate = dispatchTrustedChatCommand(
      {
        schemaVersion: 1,
        commandId: 'activate',
        ...scope,
        command: { type: 'chat.activate_tab', tabId: 'tab' },
      },
      options,
    );
    const legacyMarkReadCommand: ChatCommand = {
      type: 'chat.mark_read',
      chatId: 'tab',
    };
    Reflect.deleteProperty(legacyMarkReadCommand, 'chatId');
    Reflect.set(legacyMarkReadCommand, 'tabId', 'tab');
    const markRead = await dispatchTrustedChatCommand(
      {
        schemaVersion: 1,
        commandId: 'read',
        ...scope,
        command: legacyMarkReadCommand,
      },
      options,
    );
    expect(markRead.outcome).toBe('applied');
    expect(command.mock.calls.map(([request]) => request.command.type)).toEqual(
      ['chat.dismiss_question', 'chat.activate_tab', 'chat.mark_read'],
    );
    finishSteer?.();
    finishActivate?.();
    await Promise.all([steer, activate]);
  });

  it('keeps the direct port available while the dispatcher shuts down', async () => {
    const { port, command } = makePort();
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'shutdown',
      projectId: 'project',
      worktreeId: 'worktree',
      command: { type: 'chat.activate_tab', tabId: 'tab' },
    };
    const result = await dispatchTrustedChatCommand(request, {
      port,
      caller,
      isShuttingDown: () => true,
      instruction: (): Promise<ChatCommandResult> =>
        Promise.reject(canopyUnavailableError()),
    });
    expect(command).toHaveBeenCalledWith(request);
    expect(result.outcome).toBe('applied');
  });

  it('returns the in-flight port result when shutdown cancels its dispatcher call', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    let finishCommand: (() => void) | undefined;
    command.mockImplementationOnce(
      (request) =>
        new Promise((resolve) => {
          finishCommand = (): void =>
            resolve({
              commandId: request.commandId,
              revision: 7,
              outcome: 'applied',
            });
        }),
    );
    let shuttingDown = false;
    const result = dispatchTrustedChatCommand(
      {
        schemaVersion: 1,
        commandId: 'in-flight',
        projectId: 'project',
        worktreeId: 'worktree',
        command: { type: 'chat.activate_tab', tabId: 'tab' },
      },
      {
        port,
        caller,
        isShuttingDown: () => shuttingDown,
        instruction: (_name, params): Promise<ChatCommandResult> => {
          const running = adapter.instructions['core.chat.update'](params);
          shuttingDown = true;
          void running.then(() => undefined);
          return Promise.reject(canopyCancelledError());
        },
      },
    );
    await Promise.resolve();
    finishCommand?.();
    expect((await result).outcome).toBe('applied');
    expect(command).toHaveBeenCalledTimes(1);
  });

  it('reconstructs the host path when a canonical call has no legacy capture', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    await adapter.instructions['core.chat.create']({
      projectId: 'project',
      worktreeId: 'worktree',
      commandId: 'remote-file',
      _meta: { idempotencyKey: 'remote-file' },
      action: {
        type: 'chat.create_file_tab',
        tabId: 'file',
        fileRef: { fileRootId: 'root', relativePath: 'src/file.ts' },
      },
    });
    expect(command).toHaveBeenCalledWith({
      schemaVersion: 1,
      commandId: 'remote-file',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.create_file_tab',
        tabId: 'file',
        filePath: join(repoRoot, 'src/file.ts'),
      },
    });
  });

  it('reconstructs a portable path in a canonical seeded tab', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    await adapter.instructions['core.chat.create']({
      projectId: 'project',
      worktreeId: 'worktree',
      commandId: 'seeded-file',
      _meta: { idempotencyKey: 'seeded-file' },
      action: {
        type: 'chat.create_tab',
        tabId: 'tab',
        seedTab: {
          id: 'tab',
          title: 'File tab',
          messages: [],
          createdAt: '2026-09-30',
        },
        seedFileRef: { fileRootId: 'root', relativePath: 'src/file.ts' },
      },
    });
    expect(command).toHaveBeenCalledWith({
      schemaVersion: 1,
      commandId: 'seeded-file',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.create_tab',
        tabId: 'tab',
        seedTab: {
          id: 'tab',
          title: 'File tab',
          messages: [],
          createdAt: '2026-09-30',
          filePath: join(repoRoot, 'src/file.ts'),
        },
      },
    });
  });

  it('reattaches a portable file target in a replacement tab', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    const seedTab = {
      id: 'replacement',
      title: 'File',
      createdAt: '2026-09-30T00:00:00.000Z',
      messages: [],
    };
    await adapter.instructions['core.chat.delete']({
      projectId: 'project',
      worktreeId: 'worktree',
      commandId: 'replace',
      _meta: { idempotencyKey: 'replace' },
      action: {
        type: 'chat.close_tab',
        tabId: 'old',
        mode: 'archive',
        replacementTab: {
          type: 'chat.create_tab',
          tabId: 'replacement',
          seedTab,
          seedFileRef: { fileRootId: 'root', relativePath: 'src/file.ts' },
        },
      },
    });
    expect(command.mock.calls[0]?.[0].command).toMatchObject({
      type: 'chat.close_tab',
      replacementTab: {
        seedTab: { filePath: join(repoRoot, 'src/file.ts') },
      },
    });
  });

  it('returns keyed retry guidance when chat state is unavailable', async () => {
    const adapter = createCoreChatCommandAdapter(() => null);
    await expect(
      adapter.instructions['core.chat.create']({
        projectId: 'project',
        worktreeId: 'worktree',
        commandId: 'unavailable',
        _meta: { idempotencyKey: 'unavailable' },
        action: { type: 'chat.create_tab', tabId: 'tab' },
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
  });

  it('reattaches a portable fork destination file target', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    await adapter.instructions['core.chat.fork']({
      projectId: 'project',
      worktreeId: 'worktree',
      commandId: 'fork-file',
      _meta: { idempotencyKey: 'fork-file' },
      action: {
        type: 'chat.fork_tab',
        sourceTabId: 'old',
        targetTabId: 'fork',
        destinationCreate: {
          type: 'chat.create_tab',
          tabId: 'fork',
          seedTab: {
            id: 'fork',
            title: 'File',
            createdAt: '2026-09-30T00:00:00.000Z',
            messages: [],
          },
          seedFileRef: { fileRootId: 'root', relativePath: 'src/file.ts' },
        },
      },
    });
    expect(command.mock.calls[0]?.[0].command).toMatchObject({
      type: 'chat.fork_tab',
      destinationTab: { filePath: join(repoRoot, 'src/file.ts') },
    });
  });

  it('rejects a fork destination that does not create the target tab', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    await expect(
      adapter.instructions['core.chat.fork']({
        projectId: 'project',
        worktreeId: 'worktree',
        commandId: 'fork-mismatch',
        _meta: { idempotencyKey: 'fork-mismatch' },
        action: {
          type: 'chat.fork_tab',
          sourceTabId: 'old',
          targetTabId: 'fork',
          destinationCreate: {
            type: 'chat.create_tab',
            tabId: 'other',
            seedTab: {
              id: 'other',
              title: 'File',
              createdAt: '2026-09-30T00:00:00.000Z',
              messages: [],
            },
          },
        },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(command).not.toHaveBeenCalled();
  });

  it('rejects a raw host path in a canonical nested seed', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    await expect(
      adapter.instructions['core.chat.delete']({
        projectId: 'project',
        worktreeId: 'worktree',
        commandId: 'unsafe-replacement',
        _meta: { idempotencyKey: 'unsafe-replacement' },
        action: {
          type: 'chat.close_tab',
          tabId: 'old',
          mode: 'archive',
          replacementTab: {
            type: 'chat.create_tab',
            tabId: 'replacement',
            seedTab: {
              id: 'replacement',
              title: 'File',
              createdAt: '2026-09-30T00:00:00.000Z',
              messages: [],
              filePath: '/outside/file.ts',
            },
          },
        },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(command).not.toHaveBeenCalled();
  });

  it('retains an out-of-root host path on the direct port', async () => {
    const { port, command } = makePort();
    const instruction = jest.fn();
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'create-outside',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.create_file_tab',
        tabId: 'file',
        filePath: '/outside/file.ts',
      },
    };
    const before = getOutOfRootChatPathFallthroughCount();
    await dispatchTrustedChatCommand(request, { port, caller, instruction });
    expect(command).toHaveBeenCalledWith(request);
    expect(instruction).not.toHaveBeenCalled();
    expect(getOutOfRootChatPathFallthroughCount()).toBe(before + 1);
  });

  it('rejects file references that cross a root through a symlink', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    const outside = join(fixtureRoot, 'outside');
    await mkdir(outside);
    await symlink(outside, join(repoRoot, 'linked'));
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'linked-file',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.create_file_tab',
        tabId: 'file',
        filePath: join(repoRoot, 'linked/file.ts'),
      },
    };
    const instruction = jest.fn();
    await dispatchTrustedChatCommand(request, { port, caller, instruction });
    expect(command).toHaveBeenCalledWith(request);
    expect(instruction).not.toHaveBeenCalled();

    await symlink(join(outside, 'missing'), join(repoRoot, 'dangling'));
    await dispatchTrustedChatCommand(
      {
        ...request,
        commandId: 'dangling-file',
        command: {
          type: 'chat.create_file_tab',
          tabId: 'file',
          filePath: join(repoRoot, 'dangling/file.ts'),
        },
      },
      { port, caller, instruction },
    );
    expect(instruction).not.toHaveBeenCalled();

    await expect(
      adapter.instructions['core.chat.create']({
        projectId: 'project',
        worktreeId: 'worktree',
        commandId: 'linked-canonical',
        _meta: { idempotencyKey: 'linked-canonical' },
        action: {
          type: 'chat.create_file_tab',
          tabId: 'file',
          fileRef: { fileRootId: 'root', relativePath: 'linked/file.ts' },
        },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
  });

  it('retains host attachment patches outside the portable file contract', async () => {
    const { port, command } = makePort();
    const instruction = jest.fn();
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'attachment',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.patch_tab_settings',
        tabId: 'tab',
        patch: { pendingRevertAttachmentPath: '/private/revert.md' },
      },
    };
    const before = getUnsupportedChatHostPathFallthroughCount();
    await dispatchTrustedChatCommand(request, { port, caller, instruction });
    expect(command).toHaveBeenCalledWith(request);
    expect(instruction).not.toHaveBeenCalled();
    expect(getUnsupportedChatHostPathFallthroughCount()).toBe(before + 1);
  });

  it('routes file view mode removal through core.chat.update without a compatibility fallback', async () => {
    const { port, command } = makePort();
    const instruction = jest.fn().mockResolvedValue({
      commandId: 'clear-file-mode',
      revision: 7,
      outcome: 'applied',
    });
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'clear-file-mode',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.patch_tab_settings',
        tabId: 'file',
        patch: { fileViewMode: null },
      },
    };
    await dispatchTrustedChatCommand(request, { port, caller, instruction });
    expect(instruction).toHaveBeenCalledWith(
      'core.chat.update',
      expect.objectContaining({ action: request.command }),
      { caller, metadata: { idempotencyKey: request.commandId } },
    );
    expect(command).not.toHaveBeenCalled();
  });

  it('preserves legacy plugin tombstones and large JSON payloads on the direct port', async () => {
    const { port, command } = makePort();
    const instruction = jest.fn();
    const patch = {
      pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
      disabledGlobalPluginSelections: { collectionIds: ['inherited'] },
      pendingPlanExit: { text: 'x'.repeat(40_000) },
    };
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'large-patch',
      projectId: 'project',
      worktreeId: 'worktree',
      command: { type: 'chat.patch_tab_settings', tabId: 'tab', patch },
    };
    const before = getIncompatibleLegacyChatPayloadFallthroughCount();
    await dispatchTrustedChatCommand(request, { port, caller, instruction });
    expect(command).toHaveBeenCalledWith(request);
    expect(instruction).not.toHaveBeenCalled();
    expect(getIncompatibleLegacyChatPayloadFallthroughCount()).toBe(before + 1);
  });

  it('retains a large plan proposal that exceeds the canonical JSON bound', async () => {
    const { port, command } = makePort();
    const instruction = jest.fn();
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'large-plan',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.patch_tab_settings',
        tabId: 'tab',
        patch: { pendingPlanExit: { text: 'x'.repeat(40_000) } },
      },
    };
    await dispatchTrustedChatCommand(request, { port, caller, instruction });
    expect(command).toHaveBeenCalledWith(request);
    expect(instruction).not.toHaveBeenCalled();
  });

  it('retains large seeded tabs on the legacy path', async () => {
    const { port, command } = makePort();
    const instruction = jest.fn();
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'large-seed',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.create_tab',
        tabId: 'tab',
        seedTab: {
          id: 'tab',
          title: 'x'.repeat(40_000),
          messages: [],
          createdAt: '2026-09-30',
        },
      },
    };
    await dispatchTrustedChatCommand(request, { port, caller, instruction });
    expect(command).toHaveBeenCalledWith(request);
    expect(instruction).not.toHaveBeenCalled();
  });

  it('refuses main-only model-selection fields on direct canonical calls', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    const update = adapter.instructions['core.chat.update']({
      projectId: 'project',
      worktreeId: 'worktree',
      commandId: 'model-selection',
      _meta: { idempotencyKey: 'model-selection' },
      action: {
        type: 'chat.set_model',
        tabId: 'tab',
        model: 'model',
        providerType: 'claude',
        preserveModelSelectionMode: true,
        autoRoutedMessageId: 'message',
      },
    });
    await expect(update).rejects.toMatchObject({
      payload: { kind: 'invalid_argument' },
    });
    expect(command).not.toHaveBeenCalled();
  });

  it('accepts schema-valid main-only settings fields on direct canonical calls', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    const patches = [
      { description: 'Summary' },
      { pendingRevertAttachmentPath: null },
      { newChatStartedWatcherPending: true },
      { newChatStartedWatcherFiredAt: '2026-09-30T12:00:00Z' },
    ];
    for (let index = 0; index < patches.length; index += 1) {
      const patch = patches[index];
      const params = {
        projectId: 'project',
        worktreeId: 'worktree',
        commandId: `trusted-patch-${index}`,
        _meta: { idempotencyKey: `trusted-patch-${index}` },
        action: { type: 'chat.patch_tab_settings', tabId: 'tab', patch },
      };
      expect(CoreChatUpdateParamsSchema.safeParse(params).success).toBe(true);
      await adapter.instructions['core.chat.update'](params);
      expect(command.mock.calls[index]?.[0].command).toMatchObject({ patch });
    }
  });

  it('routes a trusted approval-mode change through its dedicated core action', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'approval-mode',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.set_approval_mode',
        tabId: 'tab',
        approvalMode: 'full-access',
      },
    };
    const instruction = jest.fn((name: string, params: unknown) => {
      expect(name).toBe('core.chat.update');
      expect(CoreChatUpdateParamsSchema.parse(params).action).toEqual(
        request.command,
      );
      return adapter.instructions['core.chat.update'](params);
    });
    const before = getIncompatibleLegacyChatPayloadFallthroughCount();
    await dispatchTrustedChatCommand(request, { port, caller, instruction });
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(command).toHaveBeenCalledWith(request);
    expect(getIncompatibleLegacyChatPayloadFallthroughCount()).toBe(before);
  });

  it('admits a trusted approval-mode change through the canonical dispatcher', async () => {
    const { port, command } = makePort();
    setChatStateCommandPort(port);
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'dispatched-approval-mode',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.set_approval_mode',
        tabId: 'tab',
        approvalMode: 'auto',
      },
    };
    try {
      await expect(
        dispatchTrustedChatCommand(
          request,
          createChatCommandDispatchOptions(port, runtime, caller),
        ),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect(command).toHaveBeenCalledTimes(1);
      expect(command).toHaveBeenCalledWith(request);
      await expect(
        runtime.instruction(
          'core.chat.update',
          CoreChatUpdateParamsSchema.parse({
            projectId: 'project',
            worktreeId: 'worktree',
            commandId: 'relay-approval-mode',
            _meta: { idempotencyKey: 'relay-approval-mode' },
            action: request.command,
          }),
          { caller, metadata: { idempotencyKey: 'relay-approval-mode' } },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(command).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.shutdown();
      setChatStateCommandPort(null);
    }
  });

  it('rejects direct canonical approval-mode changes outside the setter', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    const params = (commandId: string, action: unknown): unknown => ({
      projectId: 'project',
      worktreeId: 'worktree',
      commandId,
      _meta: { idempotencyKey: commandId },
      action,
    });
    await expect(
      adapter.instructions['core.chat.update'](
        params('direct-mode', {
          type: 'chat.set_approval_mode',
          tabId: 'tab',
          approvalMode: 'full-access',
        }),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(() =>
      adapter.instructions['core.chat.update'](
        params('patched-mode', {
          type: 'chat.patch_tab_settings',
          tabId: 'tab',
          patch: { approvalMode: 'full-access' },
        }),
      ),
    ).toThrow('approvalMode');
    expect(command).not.toHaveBeenCalled();
  });

  it('refuses an approval-mode change that differs from the trusted capture', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'captured-mode',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.set_approval_mode',
        tabId: 'tab',
        approvalMode: 'ask',
      },
    };
    const instruction = jest.fn((_name: string, params: unknown) =>
      adapter.instructions['core.chat.update']({
        ...CoreChatUpdateParamsSchema.parse(params),
        action: { ...request.command, approvalMode: 'full-access' },
      }),
    );
    await expect(
      dispatchTrustedChatCommand(request, { port, caller, instruction }),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(command).not.toHaveBeenCalled();
  });

  it('keeps a trusted settings patch carrying approval mode off the core route', async () => {
    const { port, command } = makePort();
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'trusted-patched-mode',
      projectId: 'project',
      worktreeId: 'worktree',
      command: {
        type: 'chat.patch_tab_settings',
        tabId: 'tab',
        // A typed caller cannot build this patch; the port refuses it.
        patch: Object.assign({ title: 'Patched' }, { approvalMode: 'auto' }),
      },
    };
    const instruction = jest.fn();
    const before = getIncompatibleLegacyChatPayloadFallthroughCount();
    await dispatchTrustedChatCommand(request, { port, caller, instruction });
    expect(instruction).not.toHaveBeenCalled();
    expect(command).toHaveBeenCalledWith(request);
    expect(getIncompatibleLegacyChatPayloadFallthroughCount()).toBe(before + 1);
  });

  it('returns invalid_argument for a malformed direct canonical seed', async () => {
    const { port } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    await expect(
      adapter.instructions['core.chat.create']({
        projectId: 'project',
        worktreeId: 'worktree',
        commandId: 'invalid-seed',
        _meta: { idempotencyKey: 'invalid-seed' },
        action: { type: 'chat.create_tab', tabId: 'tab', seedTab: true },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(
      CoreChatCreateParamsSchema.safeParse({
        projectId: 'project',
        worktreeId: 'worktree',
        commandId: 'invalid-seed',
        _meta: { idempotencyKey: 'invalid-seed' },
        action: { type: 'chat.create_tab', tabId: 'tab', seedTab: true },
      }).success,
    ).toBe(true);
  });
});

/**
 * `chat.input_delivery_action` through `core.chat.inputDelivery.action`
 * (CAN-9077). The legacy command keeps today's results and refusals, and a
 * remote controller's action still carries its pairing check to the
 * coordinator, so an action is refused once the pairing is gone (CAN-8457).
 * A direct core caller gets the catalog's answers: a stale row is a conflict
 * receipt, and a remote device's bridge is refused, since a direct call
 * carries no pairing check.
 *
 * The port stands in for the delivery coordinator: it applies the real
 * pairing assertion and the coordinator's classified refusals.
 */
const deliveryCaller = {
  principalId: 'test-user',
  clientInstanceId: 'test-client',
  authorityId: 'local-desktop',
  interfaceKind: 'test' as const,
  grants: ['core.chat.write' as const],
};

const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const STALE =
  'The message changed. Review its current status before trying again.';
const BUSY = 'Another message action is in progress';
const EDIT_TOKEN = '0b9d6f0e-4a8f-4c55-9a43-2f1d4d3b8e21';

type ActionCommand = Extract<
  ChatCommand,
  { type: 'chat.input_delivery_action' }
>;

function action(
  overrides: Partial<Omit<ActionCommand, 'type'>> = {},
): ActionCommand {
  return {
    type: 'chat.input_delivery_action',
    chatId: 'chat-1',
    rowId: 'row-1',
    rowRevision: 3,
    action: 'save',
    text: 'Edited there',
    editToken: EDIT_TOKEN,
    ...overrides,
  };
}

function envelope(
  command: ActionCommand,
  commandId = 'command-1',
): ChatCommandEnvelope {
  return { schemaVersion: 1, commandId, ...SCOPE, command };
}

type ActionParams = CanopyDispatcherInstructionParamsInput<
  DesktopInstructionDefinitions,
  'core.chat.inputDelivery.action'
>;

function coreParams(
  command: ActionCommand,
  commandId = 'command-1',
): ActionParams {
  return {
    scope: { workspaceId: SCOPE.projectId, worktreeId: SCOPE.worktreeId },
    commandId,
    chatId: command.chatId,
    rowId: command.rowId,
    rowRevision: command.rowRevision,
    action: command.action,
    ...(command.text === undefined ? {} : { text: command.text }),
    ...(command.editToken === undefined
      ? {}
      : { editToken: command.editToken }),
    _meta: { idempotencyKey: commandId },
  };
}

/** A delivery row behind the coordinator's checks, in the order it makes them. */
function deliveryPort(): {
  port: ChatStateCommandPort;
  command: jest.Mock<
    Promise<ChatCommandResult>,
    [ChatCommandEnvelope, ChatCommandExecutionOptions?]
  >;
  row: { revision: number; text: string };
  hold: () => () => void;
} {
  const row = { revision: 3, text: 'Hello' };
  let chatRevision = 10;
  let active = false;
  let gate: Promise<void> | null = null;
  const command = jest.fn(
    async (
      request: ChatCommandEnvelope,
      options?: ChatCommandExecutionOptions,
    ): Promise<ChatCommandResult> => {
      const delivery = request.command;
      if (delivery.type !== 'chat.input_delivery_action')
        throw new Error('Invalid delivery action');
      assertChatPairingAuthorized(options?.canCommitSend);
      if (active)
        throw classifyError(new Error(BUSY), 'external.state_changed');
      if (delivery.rowId !== 'row-1' || delivery.rowRevision !== row.revision)
        throw classifyError(new Error(STALE), 'external.state_changed');
      active = true;
      try {
        if (gate) await gate;
        // The coordinator checks the pairing again at its commit.
        assertChatPairingAuthorized(options?.canCommitSend);
        row.revision += 1;
        row.text = delivery.text ?? row.text;
        chatRevision += 1;
        return {
          commandId: request.commandId,
          revision: chatRevision,
          outcome: 'applied',
        };
      } finally {
        active = false;
      }
    },
  );
  const port: ChatStateCommandPort = {
    command,
    getState: jest.fn(() =>
      Promise.resolve({
        revision: chatRevision,
      } as unknown as ChatStateSnapshot),
    ),
    getTranscriptPage: jest.fn(),
    searchTranscript: jest.fn(),
    readVisual: jest.fn(),
    readToolOutput: jest.fn(),
    subscribe: jest.fn(() => () => {}),
  };
  const hold = (): (() => void) => {
    let open = (): void => undefined;
    gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    return () => {
      gate = null;
      open();
    };
  };
  return { port, command, row, hold };
}

describe('chat.input_delivery_action through core.chat.inputDelivery.action (CAN-9077)', () => {
  // Input delivery follows the live-turn selector, even with a local port.
  beforeEach(() => {
    jest
      .spyOn(AgentHostRouteSelector, 'selectAgentHostRoute')
      .mockReturnValue('in_process');
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each<[string, Partial<Omit<ActionCommand, 'type'>>]>([
    ['a save with its edit token', {}],
    ['a draft save', { action: 'save-draft', text: 'Draft' }],
    ['an edit', { action: 'edit', text: undefined, editToken: undefined }],
    ['a resend', { action: 'resend', text: undefined, editToken: undefined }],
    ['a dismiss', { action: 'dismiss', text: undefined, editToken: undefined }],
  ])(
    'routes %s to the core instruction and answers the legacy result unchanged',
    async (_label, overrides) => {
      const { port, command } = deliveryPort();
      const runtime = createDesktopRuntime({ chatCommandPort: port });
      const instruction = jest.spyOn(runtime, 'instruction');
      try {
        const legacy = envelope(action(overrides));
        const result = await dispatchTrustedChatCommand(
          legacy,
          createChatCommandDispatchOptions(port, runtime, deliveryCaller),
        );
        expect(instruction).toHaveBeenCalledWith(
          'core.chat.inputDelivery.action',
          coreParams(action(overrides)),
          expect.objectContaining({ caller: deliveryCaller }),
        );
        expect(command).toHaveBeenCalledTimes(1);
        expect(command).toHaveBeenCalledWith(legacy);
        expect(result).toEqual({
          commandId: 'command-1',
          revision: 11,
          outcome: 'applied',
        });
      } finally {
        await runtime.shutdown();
      }
    },
  );

  it("carries a remote controller's pairing check, so its action is refused once the pairing is gone (CAN-8457)", async () => {
    const { port, command, row } = deliveryPort();
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    let paired = true;
    const remote = (
      commandId: string,
      rowRevision: number,
    ): Promise<ChatCommandResult> =>
      dispatchTrustedChatCommand(envelope(action({ rowRevision }), commandId), {
        ...createChatCommandDispatchOptions(port, runtime, deliveryCaller),
        executionOptions: {
          remoteController: true,
          remoteInput: true,
          canCommitSend: () => paired,
        },
      });
    try {
      await expect(remote('paired', 3)).resolves.toMatchObject({
        outcome: 'applied',
      });
      expect(command.mock.calls[0]?.[1]?.remoteInput).toBe(true);
      expect(typeof command.mock.calls[0]?.[1]?.canCommitSend).toBe('function');
      paired = false;
      const before = { ...row };
      await expect(remote('unpaired', 4)).rejects.toBeInstanceOf(
        ChatSendAuthorizationRevokedError,
      );
      expect(row).toEqual(before);
    } finally {
      await runtime.shutdown();
    }
  });

  it("refuses a direct core call from a remote device's bridge, which carries no pairing check", async () => {
    const { port, command } = deliveryPort();
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    const bridge = remoteBridgeCaller(
      { controllerDeviceId: 'phone-1', bridgeId: 7 },
      ['core.chat.write'],
    );
    try {
      await expect(
        runtime.instruction(
          'core.chat.inputDelivery.action',
          coreParams(action(), 'bridge-1'),
          { caller: bridge, metadata: { idempotencyKey: 'bridge-1' } },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(command).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });

  it('answers a direct core caller a conflict receipt for a stale row, and the legacy caller the same refusal as today', async () => {
    const { port, command, row } = deliveryPort();
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    try {
      await expect(
        runtime.instruction(
          'core.chat.inputDelivery.action',
          coreParams(action({ rowRevision: 2 }), 'stale-core'),
          {
            caller: deliveryCaller,
            metadata: { idempotencyKey: 'stale-core' },
          },
        ),
      ).resolves.toEqual({
        commandId: 'stale-core',
        revision: 10,
        outcome: 'conflict',
        reason: STALE,
      });
      const legacy = dispatchTrustedChatCommand(
        envelope(action({ rowRevision: 2 }), 'stale-legacy'),
        createChatCommandDispatchOptions(port, runtime, deliveryCaller),
      );
      await expect(legacy).rejects.toThrow(STALE);
      await expect(legacy).rejects.not.toBeInstanceOf(CanopyOperationError);
      expect(command).toHaveBeenCalledTimes(2);
      expect(row.revision).toBe(3);
    } finally {
      await runtime.shutdown();
    }
  });

  it('serialises actions on one row: a second action while the first holds the row is refused, through either path', async () => {
    const { port, row, hold } = deliveryPort();
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    try {
      const release = hold();
      const first = runtime.instruction(
        'core.chat.inputDelivery.action',
        coreParams(action(), 'first'),
        { caller: deliveryCaller, metadata: { idempotencyKey: 'first' } },
      );
      await new Promise((resolve) => setImmediate(resolve));
      await expect(
        runtime.instruction(
          'core.chat.inputDelivery.action',
          coreParams(action(), 'second'),
          { caller: deliveryCaller, metadata: { idempotencyKey: 'second' } },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        dispatchTrustedChatCommand(
          envelope(action(), 'third'),
          createChatCommandDispatchOptions(port, runtime, deliveryCaller),
        ),
      ).rejects.toThrow(BUSY);
      release();
      await expect(first).resolves.toMatchObject({ outcome: 'applied' });
      expect(row.revision).toBe(4);
    } finally {
      await runtime.shutdown();
    }
  });

  it('refuses a key reused with other parameters, and writes nothing for it', async () => {
    const { port, command } = deliveryPort();
    const runtime = createDesktopRuntime({ chatCommandPort: port });
    try {
      await runtime.instruction(
        'core.chat.inputDelivery.action',
        coreParams(action(), 'keyed'),
        { caller: deliveryCaller, metadata: { idempotencyKey: 'keyed' } },
      );
      await expect(
        runtime.instruction(
          'core.chat.inputDelivery.action',
          coreParams(action({ action: 'dismiss', text: undefined }), 'keyed'),
          { caller: deliveryCaller, metadata: { idempotencyKey: 'keyed' } },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
      expect(command).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.shutdown();
    }
  });
});

// CAN-9199 S22: the archive bookkeeping moved into core-runtime behind host
// ports, so a daemon chat host can run it. These cases drive it with fake
// ports only: step order, the kept-session short-circuit, never throwing, the
// archivedAt fence, secret revocation and the restore path.
describe('core-runtime chat archive effects (CAN-9199 S22)', () => {
  const target = { projectId: 'p', worktreeId: 'w', chatId: 'c' };

  function fakeBookkeeping(failing: Set<string> = new Set()): {
    bookkeeping: ChatArchiveBookkeepingPort;
    calls: string[];
  } {
    const calls: string[] = [];
    const record =
      (name: string) =>
      (...args: unknown[]): void => {
        calls.push(name + ':' + JSON.stringify(args));
        if (failing.has(name)) throw new Error(name + ' broke');
      };
    return {
      calls,
      bookkeeping: {
        recordChatArchived: record('handback'),
        cancelArchivedChatDeferredToolsReload: record('reload'),
        removeArchivedChatDelegateWatchers: record('watchers'),
        recordChatRestored: record('restored'),
      },
    };
  }

  it('runs the archive steps in order, and only the handback for a kept session', async () => {
    const { bookkeeping, calls } = fakeBookkeeping();
    const logError = jest.fn();
    const loadBookkeeping = jest.fn(() => Promise.resolve(bookkeeping));
    const effects = createChatArchiveEffects({ loadBookkeeping, logError });
    await effects.archived(target, { archivedAt: 'T1', keepSession: false });
    expect(calls).toEqual([
      'handback:' + JSON.stringify([target, 'T1']),
      'reload:' + JSON.stringify([target]),
      'watchers:' + JSON.stringify([target]),
    ]);
    calls.length = 0;
    await effects.archived(target, { archivedAt: 'T2', keepSession: true });
    expect(calls).toEqual(['handback:' + JSON.stringify([target, 'T2'])]);
    expect(loadBookkeeping).toHaveBeenCalledTimes(2);
    expect(logError).not.toHaveBeenCalled();
  });

  it('logs a failed step and still runs the next, never throwing', async () => {
    const { bookkeeping, calls } = fakeBookkeeping(
      new Set(['handback', 'reload', 'watchers', 'restored']),
    );
    const logError = jest.fn<void, [string, unknown]>();
    const effects = createChatArchiveEffects({
      loadBookkeeping: () => Promise.resolve(bookkeeping),
      logError,
    });
    await expect(
      effects.archived(target, { archivedAt: 'T1', keepSession: false }),
    ).resolves.toBeUndefined();
    await expect(
      effects.restored({ projectId: 'p', worktreeId: 'w' }, {
        id: 'r',
      } as never),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(4);
    expect(logError.mock.calls.map(([message]) => message)).toEqual([
      '[core.chat.archive] Ledger handback failed for w/c:',
      '[core.chat.archive] Deferred-tools reload cancel failed for w/c:',
      '[core.chat.archive] Delegate watcher removal failed for w/c:',
      '[core.chat.archive] Search index restore failed for w/r:',
    ]);
  });

  function wrapped(options: {
    outcome?: 'applied' | 'already_applied' | 'conflict';
    archivedAt?: string;
    entityId?: string;
    tabs?: string[];
    archives?: { chatId: string; archivedAt: string }[];
    workflow?: boolean;
    getStateFails?: boolean;
  }): {
    adapter: ChatArchiveCommandAdapter;
    effects: { archived: jest.Mock; restored: jest.Mock };
    host: ChatArchiveHostPorts & {
      revokeClosedChatSecrets: jest.Mock;
      logError: jest.Mock;
    };
    getState: jest.Mock;
  } {
    const result = {
      commandId: 'cmd',
      revision: 2,
      outcome: options.outcome ?? ('applied' as const),
      ...(options.archivedAt === undefined
        ? {}
        : { archivedAt: options.archivedAt }),
      ...(options.entityId === undefined ? {} : { entityId: options.entityId }),
    };
    const inner: ChatArchiveCommandAdapter = {
      instructions: {
        'core.chat.archive': jest.fn(() => Promise.resolve(result)),
        'core.chat.delete': jest.fn(() => Promise.resolve(result)),
      },
    };
    const getState = jest.fn(() =>
      options.getStateFails
        ? Promise.reject(new Error('state unavailable'))
        : Promise.resolve({
            tabsFile: { tabs: (options.tabs ?? []).map((id) => ({ id })) },
            archives: options.archives ?? [],
          }),
    );
    const effects = {
      archived: jest.fn((): Promise<void> => Promise.resolve()),
      restored: jest.fn((): Promise<void> => Promise.resolve()),
    };
    const host = {
      isWorkflowChatScope: jest.fn(() => options.workflow === true),
      revokeClosedChatSecrets: jest.fn((): Promise<void> => Promise.resolve()),
      logError: jest.fn(),
    };
    const adapter = withChatArchiveEffects(
      inner,
      () => ({ getState }) as never,
      effects satisfies CoreChatArchiveEffects,
      host,
    );
    return { adapter, effects, host, getState };
  }

  const params = (
    action: Record<string, unknown>,
  ): Record<string, unknown> => ({
    projectId: 'p',
    worktreeId: 'w',
    commandId: 'cmd',
    _meta: { idempotencyKey: 'cmd' },
    action,
  });

  it('returns the adapter unchanged without effects', () => {
    const inner: ChatArchiveCommandAdapter = {
      instructions: {
        'core.chat.archive': jest.fn(),
        'core.chat.delete': jest.fn(),
      },
    };
    expect(
      withChatArchiveEffects(inner, () => null, null, {
        isWorkflowChatScope: () => false,
        revokeClosedChatSecrets: () => Promise.resolve(),
        logError: () => undefined,
      }),
    ).toBe(inner);
  });

  it('revokes secrets and runs the fenced archive bookkeeping for a closed chat', async () => {
    const { adapter, effects, host } = wrapped({
      archivedAt: 'T1',
      archives: [
        { chatId: 'a', archivedAt: 'T1' },
        { chatId: 'b', archivedAt: 'T0' },
      ],
    });
    await adapter.instructions['core.chat.delete'](
      params({
        type: 'chat.close_tabs',
        targets: [
          { tabId: 'a', mode: 'archive' },
          { tabId: 'b', mode: 'archive' },
          { tabId: 'd', mode: 'discard' },
        ],
      }),
    );
    // b's entry belongs to an older archive: the fence skips it.
    expect(host.revokeClosedChatSecrets.mock.calls).toEqual([
      [{ projectId: 'p', worktreeId: 'w', chatId: 'd' }],
      [{ projectId: 'p', worktreeId: 'w', chatId: 'a' }],
    ]);
    expect(effects.archived.mock.calls).toEqual([
      [
        { projectId: 'p', worktreeId: 'w', chatId: 'a' },
        { archivedAt: 'T1', keepSession: false },
      ],
    ]);
    expect(host.logError).not.toHaveBeenCalled();
  });

  it('keeps the session for a replay or keepSession, and skips a reopened chat', async () => {
    const replay = wrapped({
      outcome: 'already_applied',
      archives: [{ chatId: 'a', archivedAt: 'T1' }],
    });
    await replay.adapter.instructions['core.chat.archive'](
      params({ type: 'chat.archive_tab', tabId: 'a' }),
    );
    expect(replay.effects.archived).toHaveBeenCalledWith(
      { projectId: 'p', worktreeId: 'w', chatId: 'a' },
      { archivedAt: 'T1', keepSession: true },
    );
    const reopened = wrapped({
      tabs: ['a'],
      archives: [{ chatId: 'a', archivedAt: 'T1' }],
    });
    await reopened.adapter.instructions['core.chat.archive'](
      params({ type: 'chat.archive_tab', tabId: 'a', keepSession: true }),
    );
    expect(reopened.effects.archived).not.toHaveBeenCalled();
    expect(reopened.host.revokeClosedChatSecrets).not.toHaveBeenCalled();
  });

  it('leaves workflow secrets alone and runs nothing for an unapplied command', async () => {
    const workflow = wrapped({
      workflow: true,
      archives: [{ chatId: 'a', archivedAt: 'T1' }],
    });
    await workflow.adapter.instructions['core.chat.delete'](
      params({ type: 'chat.close_tab', tabId: 'a', mode: 'archive' }),
    );
    expect(workflow.host.revokeClosedChatSecrets).not.toHaveBeenCalled();
    expect(workflow.effects.archived).toHaveBeenCalledTimes(1);
    const conflict = wrapped({ outcome: 'conflict' });
    await conflict.adapter.instructions['core.chat.archive'](
      params({ type: 'chat.archive_tab', tabId: 'a' }),
    );
    expect(conflict.getState).not.toHaveBeenCalled();
  });

  it('runs the restore bookkeeping for the restored tab, falling back to the entity id', async () => {
    const restore = wrapped({ entityId: 'new', tabs: ['new'] });
    await restore.adapter.instructions['core.chat.archive'](
      params({ type: 'chat.restore_archive', archiveEntryId: 'old' }),
    );
    expect(restore.effects.restored.mock.calls).toEqual([
      [{ projectId: 'p', worktreeId: 'w' }, { id: 'new' }],
    ]);
    expect(restore.effects.archived).not.toHaveBeenCalled();
  });

  it('logs a failed state read and still returns the command result', async () => {
    const failing = wrapped({ getStateFails: true });
    await expect(
      failing.adapter.instructions['core.chat.archive'](
        params({ type: 'chat.archive_tab', tabId: 'a' }),
      ),
    ).resolves.toMatchObject({ outcome: 'applied' });
    expect(failing.host.logError).toHaveBeenCalledWith(
      '[core.chat.archive] Archive bookkeeping failed',
      expect.any(Error),
    );
  });
});

describe('daemon chat lifecycle route (CAN-9199 S28)', () => {
  type Receipt = CanopyInstructionResult<'core.chat.update'>;
  type Operation =
    | 'core.chat.create'
    | 'core.chat.update'
    | 'core.chat.fork'
    | 'core.chat.archive'
    | 'core.chat.delete';
  const envelope = (
    commandId: string,
    action: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    projectId: 'project',
    worktreeId: 'worktree',
    commandId,
    action,
    _meta: { idempotencyKey: commandId },
    ...extra,
  });
  const context = (commandId: string): CanopyHandlerContext => ({
    requestId: `req-s28-${commandId}`,
    caller,
    metadata: { idempotencyKey: commandId },
    signal: new AbortController().signal,
  });
  const receipt = (commandId: string, revision = 3): Receipt => ({
    commandId,
    revision,
    outcome: 'applied',
  });
  const commandIdOf = (params: unknown): string =>
    String(Reflect.get(Object(params), 'commandId'));
  /** Workspace types the route reads: single-repo unless named here. */
  const workspaceTypes: Record<string, string> = {
    'cowork-ws': 'cowork',
  };
  const workspaceType = (projectId: string): string | null =>
    workspaceTypes[projectId] ?? 'single-repo';

  interface Harness {
    inProcess: Record<Operation, jest.Mock<Promise<Receipt>, [unknown]>>;
    write: jest.Mock<
      ReturnType<DaemonChatLifecycleWrites['write']>,
      Parameters<DaemonChatLifecycleWrites['write']>
    >;
    scopes: unknown[];
    routed: ReturnType<typeof routeChatLifecycleInstructions>;
  }

  function harness(
    route: 'daemon' | 'in_process' = 'daemon',
    fingerprints?: ChatCommandKeyFingerprints,
  ): Harness {
    const inProcess = {
      'core.chat.fork': jest.fn((params: unknown) =>
        Promise.resolve(receipt(commandIdOf(params))),
      ),
      'core.chat.archive': jest.fn((params: unknown) =>
        Promise.resolve(receipt(commandIdOf(params))),
      ),
      'core.chat.delete': jest.fn((params: unknown) =>
        Promise.resolve(receipt(commandIdOf(params))),
      ),
      'core.chat.create': jest.fn((params: unknown) =>
        Promise.resolve(receipt(commandIdOf(params))),
      ),
      'core.chat.update': jest.fn((params: unknown) =>
        Promise.resolve(receipt(commandIdOf(params))),
      ),
    };
    const write: Harness['write'] = jest.fn((routed, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      return Promise.resolve(receipt(routed.params.commandId, 9));
    });
    const scopes: unknown[] = [];
    const guard: ChatScopeGuard = (scope, run) => {
      scopes.push(scope);
      return run();
    };
    const routed = routeChatLifecycleInstructions(inProcess, guard, {
      route: () => route,
      platform: () => 'win32',
      daemon: { write },
      workspaceType,
      ...(fingerprints && { fingerprints }),
    });
    return { inProcess, write, scopes, routed };
  }

  afterEach(() => setChatLifecycleDaemonProbe(null));

  const fork = {
    type: 'chat.fork_tab',
    sourceTabId: 'original',
    targetTabId: 'fork',
  };
  const restore = { type: 'chat.restore_archive', archiveEntryId: 'archive' };
  const localCaller = {
    ...caller,
    clientInstanceId: 'electron-web-contents:1',
  };
  const bridge = {
    ...caller,
    principalId: 'remote-device:phone',
    clientInstanceId: 'remote-bridge:7',
  };

  it.each([
    ['core.chat.fork', fork],
    ['core.chat.fork', { ...fork, atMessageId: 'anchor' }],
    ['core.chat.archive', restore],
  ] as const)(
    'Batch 1 routes a local %s, keeps bridge calls local and never retries in main',
    async (name, action) => {
      const { routed, inProcess, write } = harness();
      const params = envelope('cmd', action);
      const local = { ...context('cmd'), caller: localCaller };
      const probe = chatLifecycleRoutesToDaemon({
        route: () => 'daemon',
        workspaceType,
      });
      expect(probe(name, params, localCaller)).toBe(true);
      expect(probe(name, params, bridge)).toBe(false);
      await expect(routed[name](params, local)).resolves.toEqual(
        receipt('cmd', 9),
      );
      expect(write.mock.calls[0][0]).toEqual({ operation: name, params });
      write.mockRejectedValueOnce(new Error('refused'));
      await expect(routed[name](params, local)).rejects.toThrow();
      expect(inProcess[name]).not.toHaveBeenCalled();
      await routed[name](params, { ...local, caller: bridge });
      expect(inProcess[name]).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(2);
    },
  );

  it('Batch 1 retains fork extensions, portal, cowork and a Cowork archive, and validates new IDs and keys before sending', async () => {
    const { routed, write, inProcess } = harness();
    const local = { ...context('cmd'), caller: localCaller };
    for (const extra of [
      { cloneMode: 'continuation' },
      { sourceSdkSessionId: 'session' },
      { fastMode: false },
      { syncWarning: 'warn' },
      { destinationCreate: {} },
    ])
      await routed['core.chat.fork'](
        envelope('cmd', { ...fork, ...extra }),
        local,
      );
    for (const extra of [
      { revision: 2 },
      { origin: 'portal' },
      { projectId: 'cowork-ws' },
    ])
      await routed['core.chat.fork'](envelope('cmd', fork, extra), local);
    // CAN-9908: an archive routes with the daemon's close hooks; a
    // workspace the daemon does not serve keeps it in main.
    await routed['core.chat.archive'](
      envelope(
        'cmd',
        { type: 'chat.archive_tab', tabId: 'tab' },
        { projectId: 'cowork-ws' },
      ),
      local,
    );
    expect(inProcess['core.chat.fork']).toHaveBeenCalledTimes(8);
    expect(inProcess['core.chat.archive']).toHaveBeenCalledTimes(1);
    await expect(
      routed['core.chat.fork'](
        envelope('cmd', { ...fork, targetTabId: 'é'.repeat(65) }),
        local,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    await expect(
      routed['core.chat.archive'](envelope('other', restore), local),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps every platform enabled and names what it routes', () => {
    expect(DAEMON_CHAT_LIFECYCLE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(DAEMON_CHAT_LIFECYCLE_ROUTED_UPDATE_ACTIONS).toEqual([
      'chat.activate_tab',
      'chat.dismiss_attention',
      'chat.mark_all_archives_read',
      'chat.mark_archive_read',
      'chat.mark_read',
      'chat.mark_unread',
      'chat.patch_tab_settings',
      'chat.reject_plan_implementation_delivery',
      'chat.reorder_tabs',
      'chat.set_approval_mode',
      'chat.set_model',
    ]);
    expect(DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS).toEqual([
      'attentionDismissedAt',
      'codexFastModeEnabled',
      'customTitle',
      'deferredToolsAllowed',
      'description',
      'fileDiffContext',
      'fileViewMode',
      'interfaceMode',
      'modelConfig',
      'pinned',
      'planMode',
      'pluginSelections',
      'proposalMode',
      'thinkingLevel',
      'title',
      'unread',
    ]);
  });

  it('answers in process under the in_process route', async () => {
    const { inProcess, write, routed } = harness('in_process');
    const params = envelope('c1', { type: 'chat.create_tab', tabId: 'tab' });
    await expect(
      routed['core.chat.create'](params, context('c1')),
    ).resolves.toMatchObject({ revision: 3 });
    expect(inProcess['core.chat.create']).toHaveBeenCalledWith(
      params,
      context('c1'),
    );
    expect(write).not.toHaveBeenCalled();
  });

  it.each<[string, Operation, Record<string, unknown>]>([
    [
      'plain create',
      'core.chat.create',
      { type: 'chat.create_tab', tabId: 'tab' },
    ],
    [
      'activate',
      'core.chat.update',
      { type: 'chat.activate_tab', tabId: 'tab' },
    ],
    [
      'mark read',
      'core.chat.update',
      { type: 'chat.mark_read', chatId: 'tab' },
    ],
    [
      'terminal plan refusal',
      'core.chat.update',
      {
        type: 'chat.reject_plan_implementation_delivery',
        chatId: 'tab',
        userMessageId: 'msg',
      },
    ],
    [
      'display patch',
      'core.chat.update',
      {
        type: 'chat.patch_tab_settings',
        tabId: 'tab',
        patch: { customTitle: 'Renamed', pinned: true },
      },
    ],
    // CAN-9199 B2-B: the live session port and the file roots.
    [
      'model change',
      'core.chat.update',
      {
        type: 'chat.set_model',
        tabId: 'tab',
        model: 'm',
        providerType: 'claude',
      },
    ],
    [
      'model change with settings, harness, notice, and remote guards',
      'core.chat.update',
      {
        type: 'chat.set_model',
        tabId: 'tab',
        model: 'm',
        providerType: 'claude',
        executionHarness: 'claude',
        expectedProviderType: 'codex',
        requireProviderSwitchConfirmation: true,
        publishGuardId: 'guard-1',
        settings: {
          thinkingLevel: 'high',
          modelConfig: { thinkingLevel: 'high' },
          codexFastModeEnabled: false,
          interfaceMode: null,
        },
        notice: { id: 'n1', timestamp: 1, text: 'Switched' },
      },
    ],
    [
      'approval mode',
      'core.chat.update',
      { type: 'chat.set_approval_mode', tabId: 'tab', approvalMode: 'ask' },
    ],
    [
      'plan mode patch',
      'core.chat.update',
      {
        type: 'chat.patch_tab_settings',
        tabId: 'tab',
        patch: { planMode: true },
      },
    ],
    [
      'file tab',
      'core.chat.create',
      { type: 'chat.create_file_tab', tabId: 'file' },
    ],
    [
      'plugin selections create',
      'core.chat.create',
      { type: 'chat.create_tab', tabId: 'tab', pluginSelections: {} },
    ],
  ])(
    'sends a %s to the daemon with no fallback',
    async (_label, operation, action) => {
      const { inProcess, write, scopes, routed } = harness();
      await expect(
        routed[operation](envelope('d1', action), context('d1')),
      ).resolves.toMatchObject({ revision: 9 });
      expect(write).toHaveBeenCalledTimes(1);
      const [sent, , signal, metadata] = write.mock.calls[0] ?? [];
      expect(sent).toMatchObject({
        operation,
        params: { commandId: 'd1', action },
      });
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(metadata).toMatchObject({ idempotencyKey: 'd1' });
      expect(scopes).toEqual([
        { projectId: 'project', worktreeId: 'worktree' },
      ]);
      expect(inProcess[operation]).not.toHaveBeenCalled();

      // A reached daemon's refusal stays typed; nothing falls back.
      write.mockRejectedValueOnce(
        new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'no',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        routed[operation](envelope('d2', action), context('d2')),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      expect(inProcess[operation]).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Operation, Record<string, unknown>]>([
    [
      'auto-archive patch',
      'core.chat.update',
      {
        type: 'chat.patch_tab_settings',
        tabId: 'tab',
        patch: { autoArchive: true },
      },
    ],
    [
      'seeded transcript create',
      'core.chat.create',
      {
        type: 'chat.create_tab',
        tabId: 'tab',
        seedTab: { id: 'tab', messages: [{ id: 'm' }] },
      },
    ],
  ])('keeps a %s in Electron main', async (_label, operation, action) => {
    const { inProcess, write, routed } = harness();
    await routed[operation](envelope('m1', action), context('m1'));
    expect(inProcess[operation]).toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ['a portal command', { origin: 'portal' }],
    ['a web core revision', { revision: 2 }],
    ['a Bot scope', { projectId: APP_ADVISOR_PROJECT_ID }],
    ['a case-folded Bot scope', { projectId: 'APP-ADVISOR' }],
    [
      'a shared-container viewer scope',
      { projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID },
    ],
    [
      'a case-folded viewer scope',
      { projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID.toUpperCase() },
    ],
    ['a plan-explore scope', { projectId: PLAN_EXPLORE_CHAT_PROJECT_ID }],
    ['the standalone chat scope', { projectId: STANDALONE_CHAT_PROJECT_ID }],
    ['a reserved app scope', { projectId: 'remote-preview' }],
    ['a Cowork workspace', { projectId: 'cowork-ws' }],
  ])('keeps %s in Electron main', async (_label, extra) => {
    const { inProcess, write, routed } = harness();
    for (const [operation, action] of [
      ['core.chat.update', { type: 'chat.activate_tab', tabId: 'tab' }],
      ['core.chat.create', { type: 'chat.create_tab', tabId: 'tab' }],
    ] as const) {
      await routed[operation](envelope('s1', action, extra), context('s1'));
      expect(inProcess[operation]).toHaveBeenCalled();
    }
    expect(write).not.toHaveBeenCalled();
  });

  const replacementTab = {
    type: 'chat.create_tab',
    tabId: 'next',
    title: 'New chat',
    providerType: 'codex',
    model: 'gpt-5',
    modelConfig: { thinkingLevel: 'high' },
    pluginSelections: {
      collectionIds: ['tools'],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
    },
    deferredToolsAllowed: false,
    interfaceMode: 'canopy',
    approvalMode: 'ask',
    aiCreditsRouting: { active: true, scope: 'persistent', activatedAt: 123 },
  };
  const replacement = {
    replacementTabId: replacementTab.tabId,
    replacementTab,
  };
  const closeLast = { type: 'chat.close_tab', tabId: 'tab', mode: 'archive' };
  const closeAll = {
    type: 'chat.close_tabs',
    targets: [
      { tabId: 'a', mode: 'archive' },
      { tabId: 'b', mode: 'discard_empty' },
    ],
  };
  it.each<[string, Record<string, unknown>]>([
    ['close', closeLast],
    ['bulk', closeAll],
    ['hydrated close-last', { ...closeLast, ...replacement }],
    ['hydrated close-all', { ...closeAll, ...replacement }],
  ])(
    'CAN-9908 admits daemon-only %s through legacy IPC without compatibility writes',
    async (_label, action) => {
      const { port, command } = makePort();
      const { write, routed, inProcess } = harness();
      setChatLifecycleDaemonProbe(
        chatLifecycleRoutesToDaemon({
          route: () => 'daemon',
          platform: () => 'win32',
          workspaceType,
        }),
      );
      const commandId = 'legacy-close';
      await expect(
        dispatchChatCommandForLegacyIpc(
          {
            schemaVersion: 1,
            commandId,
            projectId: 'project',
            worktreeId: 'worktree',
            command: action,
          },
          {
            daemonOnly: true,
            caller: localCaller,
            port,
            instruction: (name, params) => {
              expect(name).toBe('core.chat.delete');
              return routed['core.chat.delete'](params, {
                ...context(commandId),
                caller: localCaller,
              });
            },
          },
        ),
      ).resolves.toMatchObject({ outcome: 'applied', revision: 9 });
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0]?.[0]).toMatchObject({
        operation: 'core.chat.delete',
        params: { commandId, action },
      });
      expect(command).not.toHaveBeenCalled();
      expect(inProcess['core.chat.delete']).not.toHaveBeenCalled();
    },
  );

  describe('CAN-9908 R1 desktop owner', () => {
    const target = {
      projectId: 'project',
      worktreeId: 'worktree',
      chatId: 'chat',
    };
    const archivedAt = '2026-12-10T12:34:56.789Z';
    const ports = {
      hasTerminalTurn: (): Promise<boolean> => Promise.resolve(false),
      loadBookkeeping: (): Promise<typeof ArchiveBookkeeping> =>
        import('../../lib/chat-archive-bookkeeping'),
    };

    afterEach(() => {
      jest.dontMock('../daemon-delegation-control-route');
      jest.dontMock('@canopy/core-runtime/node/agent/session');
      jest.dontMock('../../agent-secrets/lifecycle');
      jest.dontMock('../../chat-search/service');
      jest.dontMock('../../deferred-tools/reload-coordinator');
      jest.dontMock('../../ledger/session-end-sweep-ports');
      jest.dontMock('../../lib/chat-snapshot-reader');
      jest.dontMock('../../lib/chat-archive-bookkeeping');
    });

    it('CAN-9908 refuses a cold manual archive until the daemon confirms delegation cleanup', async () => {
      await jest.isolateModulesAsync(async () => {
        const control = jest.fn();
        jest.doMock('../../agent-secrets/lifecycle', () => ({}));
        jest.doMock('../daemon-delegation-control-route', () => ({
          selectDaemonDelegationControl: (): boolean => true,
          closeDelegationScopeInDaemon: control,
        }));
        const session = await import('@canopy/core-runtime/node/agent/session');
        const { desktopDelegationLifecycle } =
          await import('../../agents/delegation/lifecycle');
        session.installDelegationLifecycle(desktopDelegationLifecycle);
        expect(session.hasDelegationLifecycle()).toBe(false);
        const { DaemonControlNotOfferedError } =
          await import('../core-managed-delegation-adapter');
        const { markUnreachable } =
          await import('../electron-daemon-connection');
        const { CanopyClientError } = await import('@canopy/core-client');
        const {
          answerChatCloseOwnerRequest,
          createElectronChatCloseOwnerHost,
        } = await import('../chat-close-owner-responder');
        const { createPipelineOwnerChannel } =
          await import('@canopy/core-runtime/node/pipeline/execution/owner-channel');
        const { createDaemonChatCloseHooks } =
          await import('../../../../../core-daemon/src/chat-host-close-hooks');
        const { withDaemonChatClose } =
          await import('../../../../../core-daemon/src/__tests__/chat-host-lifecycle-route-suite');
        const owner = createPipelineOwnerChannel();
        const host = createElectronChatCloseOwnerHost({
          ...ports,
          getPort: () => null,
        });
        const teardown = jest
          .spyOn(host, 'teardown')
          .mockResolvedValue(undefined);
        const revoke = jest
          .spyOn(host, 'revokeSecrets')
          .mockResolvedValue(undefined);
        jest.spyOn(host, 'handback').mockResolvedValue(true);
        jest.spyOn(owner, 'ownerSubscribed').mockReturnValue(true);
        jest.spyOn(owner.broker, 'servesOwner').mockReturnValue(true);
        jest
          .spyOn(owner.broker, 'raiseOwner')
          .mockImplementation((envelope) =>
            answerChatCloseOwnerRequest(envelope, host),
          );
        const dataRoot = await mkdtemp(join(tmpdir(), 'chat-close-owner-'));
        const hooks = createDaemonChatCloseHooks({ owner, dataRoot });
        try {
          await withDaemonChatClose(
            hooks.ports,
            dataRoot,
            async ({ target, read, close }) => {
              const before = await read();
              expect(before).toMatchObject({
                tabs: [target.chatId],
                archived: [],
              });
              control
                .mockRejectedValueOnce(new DaemonControlNotOfferedError())
                .mockRejectedValueOnce(
                  new CanopyClientError({
                    kind: 'unavailable',
                    code: 'core.managedDelegation.ownerUnavailable',
                    message: 'No delegation owner',
                    retry: { kind: 'never' },
                  }),
                )
                .mockRejectedValueOnce(
                  markUnreachable(
                    new Error('Lost connection'),
                    'connection_lost',
                  ),
                )
                .mockResolvedValueOnce(undefined)
                .mockResolvedValueOnce({ ok: true });
              for (const id of [
                'unavailable',
                'no-owner',
                'lost',
                'unconfirmed',
              ]) {
                await expect(close(id)).rejects.toMatchObject({
                  payload: {
                    kind: 'capability_unavailable',
                    details: { reason: 'close_hooks_unavailable' },
                  },
                });
                expect(control).toHaveBeenLastCalledWith(target);
                expect(await read()).toEqual(before);
                expect(teardown).not.toHaveBeenCalled();
                expect(revoke).not.toHaveBeenCalled();
              }
              await expect(close('confirmed')).resolves.toMatchObject({
                outcome: 'applied',
              });
              expect((await read()).archived).toEqual([target.chatId]);
              expect(control).toHaveBeenCalledTimes(5);
              expect(teardown).toHaveBeenCalledTimes(1);
            },
          );
        } finally {
          hooks.close();
          await rm(dataRoot, { recursive: true, force: true });
        }
      });
    });

    it.each<[string, string[]]>([
      ['manual archive', ['chat']],
      ['bulk close', ['chat', 'other']],
    ])(
      'CAN-9908 fences cold delegations once for a null-service %s',
      async (_label, chatIds) => {
        await jest.isolateModulesAsync(async () => {
          const close = jest.fn().mockResolvedValue({ ok: true });
          jest.doMock('../daemon-delegation-control-route', () => ({
            selectDaemonDelegationControl: (): boolean => true,
            closeDelegationScopeInDaemon: close,
          }));
          const destroy = jest.fn();
          const blocked = jest.fn().mockReturnValue(null);
          jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
            chatCloseBlockReason: blocked,
            destroySession: destroy,
            buildSessionKey: (): string => 'session',
            markSessionTeardownCause: jest.fn(),
          }));
          jest.doMock('../../agent-secrets/lifecycle', () => ({}));
          jest.doMock('../../lib/chat-archive-bookkeeping', () => ({
            cancelArchivedChatDeferredToolsReload: jest.fn(),
            removeArchivedChatDelegateWatchers: jest.fn(),
          }));
          const {
            answerChatCloseOwnerRequest,
            createElectronChatCloseOwnerHost,
          } = await import('../chat-close-owner-responder');
          const host = createElectronChatCloseOwnerHost({
            ...ports,
            getPort: () => null,
          });
          const prepare = (
            keepSession: boolean,
          ): ReturnType<typeof answerChatCloseOwnerRequest> =>
            answerChatCloseOwnerRequest(
              {
                request: {
                  action: 'owner.chat.close.prepare',
                  projectId: target.projectId,
                  worktreeId: target.worktreeId,
                  chatIds: [...chatIds],
                  keepSession,
                },
              },
              host,
            );

          await prepare(true);
          blocked.mockImplementation((_project, _worktree, id) =>
            id === chatIds.at(-1) ? 'delegates' : null,
          );
          await expect(prepare(false)).resolves.toMatchObject({
            result: { value: { blocked: [{ chatId: chatIds.at(-1) }] } },
          });
          expect(close).not.toHaveBeenCalled();
          blocked.mockReturnValue(null);
          close.mockRejectedValueOnce(new Error('scope still active'));
          await expect(prepare(false)).rejects.toThrow('scope still active');
          expect(destroy).not.toHaveBeenCalled();
          close.mockClear();

          await prepare(false);
          const targets = chatIds.map((chatId) => ({ ...target, chatId }));
          expect(close.mock.calls).toEqual(targets.map((item) => [item]));
          for (const item of targets) {
            await answerChatCloseOwnerRequest(
              {
                request: {
                  action: 'owner.chat.close.teardown',
                  ...item,
                  archived: true,
                  keepSession: false,
                },
              },
              host,
            );
          }
          expect(destroy.mock.calls).toEqual(
            chatIds.map((id) => [
              'project',
              'worktree',
              id,
              { retainDelegations: true },
            ]),
          );
          expect(close).toHaveBeenCalledTimes(chatIds.length);
        });
      },
    );

    it('keys Ledger handback by the committed archive time even on replay', async () => {
      await jest.isolateModulesAsync(async () => {
        const notify = jest.fn().mockResolvedValue('recorded');
        jest.doMock('../../ledger/session-end-sweep-ports', () => ({
          notifyLedgerSessionEnded: notify,
        }));
        jest.doMock('../../agent-secrets/lifecycle', () => ({}));
        jest.doMock('../../chat-search/service', () => ({}));
        jest.doMock('../../deferred-tools/reload-coordinator', () => ({}));
        const {
          answerChatCloseOwnerRequest,
          createElectronChatCloseOwnerHost,
        } = await import('../chat-close-owner-responder');
        const request = {
          action: 'owner.chat.close.handback' as const,
          ...target,
          archivedAt,
        };
        const host = createElectronChatCloseOwnerHost(ports);
        for (let attempt = 0; attempt < 2; attempt++) {
          await answerChatCloseOwnerRequest({ request }, host);
        }
        const transition = {
          target: { projectId: 'project', worktreeId: 'worktree' },
          actor: { kind: 'chat', originKey: 'chat' },
          recipient: { kind: 'user' },
          reason: 'chat_archived',
          transitionKey: `chat-archive:project:worktree:chat:${archivedAt}`,
          transitionAt: archivedAt,
        };
        expect(notify.mock.calls).toEqual([[transition], [transition]]);
      });
    });

    it('schedules idle release without a main service and retains restored chats', async () => {
      await jest.isolateModulesAsync(async () => {
        const release = jest.fn<void, [unknown, () => Promise<string>]>();
        const idle = jest.fn();
        const getService = jest.fn(() => null);
        const reload = jest.fn(() => false);
        const read = jest.fn();
        jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
          markChatSessionIdle: idle,
          agentSessionRuntime: jest
            .fn()
            .mockReturnValue({ releaseChatSessionWhenIdle: release }),
        }));
        jest.doMock('../../agent-secrets/lifecycle', () => ({}));
        jest.doMock('../../chat-search/service', () => ({}));
        jest.doMock('../../ledger/session-end-sweep-ports', () => ({}));
        jest.doMock('../../deferred-tools/reload-coordinator', () => ({
          deferredToolsReloadCoordinator: { hasActiveReload: reload },
        }));
        jest.doMock('../../lib/chat-snapshot-reader', () => ({
          desktopChatReader: jest
            .fn()
            .mockReturnValue({ grants: ['core.chat.read'] }),
          readChatSnapshot: read,
        }));
        const {
          answerChatCloseOwnerRequest,
          createElectronChatCloseOwnerHost,
        } = await import('../chat-close-owner-responder');
        await expect(
          answerChatCloseOwnerRequest(
            {
              request: {
                action: 'owner.chat.close.teardown',
                ...target,
                archived: true,
                keepSession: true,
              },
            },
            createElectronChatCloseOwnerHost({ ...ports, getPort: getService }),
          ),
        ).resolves.toMatchObject({ result: { value: { settled: true } } });
        expect(getService).toHaveReturnedWith(null);
        expect(idle).toHaveBeenCalledWith('project', 'worktree', 'chat');
        expect(release).toHaveBeenCalledWith(target, expect.any(Function));
        const confirm = release.mock.calls[0][1];
        const archived = {
          workspaceId: 'project',
          worktreeId: 'worktree',
          archives: [{ chatId: 'chat', archivedAt }],
          tabs: { items: [] },
          runtimeByChatId: {},
          queue: [],
        };
        reload.mockReturnValueOnce(true);
        await expect(confirm()).resolves.toBe('wait');
        expect(read).not.toHaveBeenCalled();
        read.mockResolvedValueOnce({
          ...archived,
          runtimeByChatId: {
            chat: { status: 'starting', queuedMessageIds: [] },
          },
        });
        await expect(confirm()).resolves.toBe('wait');
        read.mockResolvedValueOnce({
          ...archived,
          queue: [{ chatId: 'chat', entries: [{ id: 'pending' }] }],
        });
        await expect(confirm()).resolves.toBe('wait');
        read.mockResolvedValueOnce(archived);
        await expect(confirm()).resolves.toBe('release');
        expect(read).toHaveBeenLastCalledWith(
          { projectId: target.projectId, worktreeId: target.worktreeId },
          { grants: ['core.chat.read'] },
          target.chatId,
        );
        read.mockResolvedValueOnce({
          ...archived,
          tabs: { items: [{ chatId: 'chat' }] },
        });
        await expect(confirm()).resolves.toBe('retain');
        read.mockResolvedValueOnce({ ...archived, archives: [] });
        await expect(confirm()).resolves.toBe('retain');
      });
    });
  });

  it('CAN-9908: routes closes the daemon serves whole, with its close hooks, and keeps the rest in Electron main', async () => {
    const { inProcess, write, routed } = harness();
    for (const [operation, action] of [
      ['core.chat.archive', { type: 'chat.archive_tab', tabId: 'tab' }],
      [
        'core.chat.archive',
        { type: 'chat.archive_tab', tabId: 'tab', keepSession: true },
      ],
      [
        'core.chat.delete',
        { type: 'chat.close_tab', tabId: 'tab', mode: 'archive' },
      ],
      [
        'core.chat.delete',
        {
          type: 'chat.close_tab',
          tabId: 'tab',
          mode: 'discard_empty',
          replacementTabId: 'next',
        },
      ],
      ['core.chat.delete', closeAll],
      ['core.chat.delete', { ...closeLast, ...replacement }],
      ['core.chat.delete', { ...closeAll, ...replacement }],
    ] as const) {
      const id = `c9908-${String(write.mock.calls.length)}`;
      await expect(
        routed[operation](envelope(id, action), {
          ...context(id),
          caller: localCaller,
        }),
      ).resolves.toMatchObject({ revision: 9 });
    }
    expect(write.mock.calls.map(([target]) => target.operation)).toEqual([
      'core.chat.archive',
      'core.chat.archive',
      'core.chat.delete',
      'core.chat.delete',
      'core.chat.delete',
      'core.chat.delete',
      'core.chat.delete',
    ]);
    expect(inProcess['core.chat.delete']).not.toHaveBeenCalled();

    // A used chat's discard, inconsistent or nonportable replacements and
    // the web core's tab-scoped close aren't daemon commands.
    write.mockClear();
    for (const action of [
      { type: 'chat.close_tab', tabId: 'tab', mode: 'discard' },
      {
        type: 'chat.close_tabs',
        targets: [
          { tabId: 'a', mode: 'archive' },
          { tabId: 'b', mode: 'discard' },
        ],
      },
      // An unpaired create omits the ID used by the close transaction.
      { ...closeLast, replacementTab },
      { ...closeLast, ...replacement, replacementTabId: 'different' },
      {
        ...closeAll,
        ...replacement,
        replacementTab: { ...replacementTab, seedTab: { messages: [] } },
      },
      {
        ...closeLast,
        ...replacement,
        replacementTab: {
          ...replacementTab,
          aiCreditsRouting: { active: true },
        },
      },
      { type: 'chat.close_tab', tabId: 'tab', mode: 'archive', scope: 'tab' },
    ])
      expect(
        daemonRoutedLifecycle(
          'core.chat.delete',
          envelope('c9908-main', action),
          () => 'single-repo',
        ),
      ).toBeUndefined();
    await routed['core.chat.delete'](
      envelope('c9908-main', {
        type: 'chat.close_tab',
        tabId: 'tab',
        mode: 'discard',
      }),
      { ...context('c9908-main'), caller: localCaller },
    );
    expect(inProcess['core.chat.delete']).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it('CAN-9908: main answers the daemon close hooks from its own state', async () => {
    const { answerChatCloseOwnerRequest } =
      await import('../chat-close-owner-responder');
    const scope = { projectId: 'project', worktreeId: 'worktree' };
    const torn: unknown[] = [];
    const host = {
      closeBlockReason: jest.fn((_p: string, _w: string, chatId: string) =>
        Promise.resolve(
          chatId === 'busy'
            ? ('delegates' as const)
            : chatId === 'term'
              ? ('terminal' as const)
              : null,
        ),
      ),
      closeDelegations: jest.fn(),
      revokeSecrets: jest.fn((target: { chatId: string }) =>
        target.chatId === 'locked'
          ? Promise.reject(new Error('vault'))
          : Promise.resolve(),
      ),
      handback: jest.fn(() => Promise.resolve(true)),
      teardown: jest.fn((target: unknown, how: unknown) => {
        torn.push([target, how]);
        return Promise.resolve();
      }),
    };
    await expect(
      answerChatCloseOwnerRequest(
        {
          request: {
            action: 'owner.chat.close.prepare',
            ...scope,
            chatIds: ['idle', 'busy', 'term', 'busy'],
            keepSession: false,
          },
        },
        host,
      ),
    ).resolves.toEqual({
      result: {
        status: 'owner',
        value: {
          kind: 'chat.close.prepare',
          blocked: [
            { chatId: 'busy', reason: 'delegates' },
            { chatId: 'term', reason: 'terminal' },
          ],
        },
      },
    });
    // The duplicate is checked once.
    expect(host.closeBlockReason).toHaveBeenCalledTimes(3);
    await expect(
      answerChatCloseOwnerRequest(
        {
          request: {
            action: 'owner.chat.close.revokeSecrets',
            ...scope,
            chatId: 'idle',
          },
        },
        host,
      ),
    ).resolves.toMatchObject({
      result: { value: { kind: 'chat.close.revokeSecrets', revoked: true } },
    });
    // A vault failure is never reported as revoked.
    await expect(
      answerChatCloseOwnerRequest(
        {
          request: {
            action: 'owner.chat.close.revokeSecrets',
            ...scope,
            chatId: 'locked',
          },
        },
        host,
      ),
    ).resolves.toMatchObject({
      result: { value: { kind: 'chat.close.revokeSecrets', revoked: false } },
    });
    await expect(
      answerChatCloseOwnerRequest(
        {
          request: {
            action: 'owner.chat.close.teardown',
            ...scope,
            chatId: 'idle',
            keepSession: true,
            archived: true,
          },
        },
        host,
      ),
    ).resolves.toMatchObject({
      result: { value: { kind: 'chat.close.teardown', settled: true } },
    });
    expect(torn).toEqual([
      [
        { ...scope, chatId: 'idle' },
        { keepSession: true, archived: true },
      ],
    ]);
    // An unreadable close-block check fails the request (the daemon then
    // commits nothing).
    host.closeBlockReason.mockRejectedValueOnce(new Error('unreadable'));
    await expect(
      answerChatCloseOwnerRequest(
        {
          request: {
            action: 'owner.chat.close.prepare',
            ...scope,
            chatIds: ['idle'],
            keepSession: false,
          },
        },
        host,
      ),
    ).rejects.toThrow('unreadable');
  });

  it('keeps a workspace with no registered type in Electron main', () => {
    expect(
      daemonRoutedLifecycle(
        'core.chat.update',
        envelope('u1', { type: 'chat.activate_tab', tabId: 'tab' }),
        () => null,
      ),
    ).toBeUndefined();
  });

  it('caps a routed new chat id at 128 UTF-8 bytes', async () => {
    const { write, routed } = harness();
    await expect(
      routed['core.chat.create'](
        envelope('cap-ok', { type: 'chat.create_tab', tabId: 'a'.repeat(128) }),
        context('cap-ok'),
      ),
    ).resolves.toMatchObject({ revision: 9 });
    await expect(
      routed['core.chat.create'](
        envelope('cap-long', {
          type: 'chat.create_tab',
          tabId: `${'a'.repeat(127)}é`,
        }),
        context('cap-long'),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        details: { reason: 'id-too-long', length: 129, max: 128 },
      },
    });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('binds one command key across the daemon and in-process sides', async () => {
    const fingerprints = new ChatCommandKeyFingerprints();
    const { port } = makePort();
    const adapter = createCoreChatCommandAdapter(
      () => port,
      undefined,
      fingerprints,
    );
    const { write, routed } = harness('daemon', fingerprints);
    const activate = envelope('shared', {
      type: 'chat.activate_tab',
      tabId: 'tab',
    });
    await routed['core.chat.update'](activate, context('shared'));
    expect(write).toHaveBeenCalledTimes(1);
    // A main-retained action under the daemon-routed key conflicts...
    await expect(
      adapter.instructions['core.chat.update'](
        envelope('shared', {
          type: 'chat.set_model',
          tabId: 'tab',
          model: 'm',
          providerType: 'claude',
        }),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    // ...and a daemon-routed action under a main-bound key conflicts too
    // (another computer's read mark stays in main and commits there).
    await expect(
      adapter.instructions['core.chat.update'](
        envelope(
          'main-first',
          { type: 'chat.mark_read', chatId: 'tab' },
          { origin: 'portal' },
        ),
      ),
    ).resolves.toMatchObject({ outcome: 'applied' });
    await expect(
      routed['core.chat.update'](
        envelope('main-first', { type: 'chat.activate_tab', tabId: 'tab' }),
        context('main-first'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('keeps the command key bound when the daemon outcome is unknown', async () => {
    const fingerprints = new ChatCommandKeyFingerprints();
    const { write, routed } = harness('daemon', fingerprints);
    write.mockRejectedValueOnce(new CanopyOutcomeUnknownError());
    const failure: unknown = await routed['core.chat.update'](
      envelope('lost', { type: 'chat.activate_tab', tabId: 'tab' }),
      context('lost'),
    ).catch((error: unknown) => error);
    // The route answers typed, keeping the unknown outcome as its cause.
    expect(failure).toBeInstanceOf(CanopyOperationError);
    expect(
      failure instanceof CanopyOperationError ? failure.runtimeCause : failure,
    ).toBeInstanceOf(CanopyOutcomeUnknownError);
    // The daemon may have committed, so other params under the key conflict.
    await expect(
      routed['core.chat.update'](
        envelope('lost', { type: 'chat.mark_read', chatId: 'tab' }),
        context('lost'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    // A plain refusal releases the key: other params may reuse it.
    write.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'no',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      routed['core.chat.update'](
        envelope('refused', { type: 'chat.activate_tab', tabId: 'tab' }),
        context('refused'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    await expect(
      routed['core.chat.update'](
        envelope('refused', { type: 'chat.mark_read', chatId: 'tab' }),
        context('refused'),
      ),
    ).resolves.toMatchObject({ revision: 9 });
  });

  it('keeps a sent command bound as unknown through a real client cancel or session teardown, and a same-key replay reconciles it', async () => {
    // The daemon side: a core runtime served over the daemon control-stream
    // code, whose keyed handler commits after the caller has given up.
    const committed = new Map<string, Receipt>();
    let calls = 0;
    let entered: () => void = () => undefined;
    let proceed: () => void = () => undefined;
    let settled: () => void = () => undefined;
    const hold = (): {
      entered: Promise<void>;
      settled: Promise<void>;
    } => {
      const gate = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      const result = {
        entered: new Promise<void>((resolve) => {
          entered = resolve;
        }),
        settled: new Promise<void>((resolve) => {
          settled = resolve;
        }),
      };
      held = gate;
      return result;
    };
    let held: Promise<void> | null = null;
    const update = CORE_INSTRUCTION_DEFINITIONS['core.chat.update'];
    const runtime = createRuntimeProfileGraph({
      profile: 'core',
      identity: { runtimeId: 's28-test', hostId: 'local', authorityId: 's28' },
      modules: [
        defineRuntimeModule({
          name: 'core.chat.s28-test',
          plane: 'core',
          definitions: {
            queries: {},
            instructions: { 'core.chat.update': update },
            streams: {},
          },
          handlers: {
            queries: {},
            instructions: {
              'core.chat.update': async (params) => {
                calls += 1;
                const prior = committed.get(params.commandId);
                if (prior) return prior;
                const gate = held;
                held = null;
                entered();
                if (gate) await gate;
                const done: Receipt = {
                  commandId: params.commandId,
                  revision: 40 + committed.size,
                  outcome: 'applied',
                };
                committed.set(params.commandId, done);
                settled();
                return done;
              },
            },
            streams: {},
          },
        }),
      ],
      principalFor: () => 'interface',
      phaseDeadlineMs: 5_000,
    });
    await runtime.start();
    const auth = { secret: 's28-lifecycle', dataRootHash: '0'.repeat(64) };
    const sessions: { close(): Promise<void> }[] = [];
    const connect = async (): Promise<ElectronDaemonClient> => {
      const [clientWire, serverWire] = duplexPair();
      const closed = new AbortController();
      serverWire.once('close', () => closed.abort());
      const chunks = serverWire[Symbol.asyncIterator]();
      sessions.push(
        serveCanopyControlStream({
          stream: {
            signal: closed.signal,
            read: async (): Promise<Uint8Array | null> => {
              const next = await chunks.next();
              if (next.done) return null;
              const value: unknown = next.value;
              if (!(value instanceof Uint8Array)) throw new Error('bytes');
              return value;
            },
            write: (bytes) =>
              new Promise<void>((resolve, reject) =>
                serverWire.write(bytes, (error) =>
                  error ? reject(error) : resolve(),
                ),
              ),
            close: (): Promise<void> => {
              serverWire.destroy();
              return Promise.resolve();
            },
          },
          auth,
          dispatcher: runtime.dispatcher,
          operations: runtime.operations,
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:chat-lifecycle',
            authorityId: 's28',
            interfaceKind: 'desktop',
            grants: ['core.chat.write'],
          },
          obligations: { hold: () => (): void => undefined },
          buildVersion: 'test',
        }),
      );
      const client = await createCanopyClient({
        connection: await createCanopyFramedConnection(clientWire, {
          role: 'client',
          auth,
        }),
        clientName: 's28-test',
        clientVersion: '1',
        definitions: {
          queries: {},
          instructions: { 'core.chat.update': update },
          streams: {},
        },
      });
      return client;
    };
    let client = await connect();
    const fingerprints = new ChatCommandKeyFingerprints();
    const inProcess = {
      'core.chat.fork': jest.fn((params: unknown) =>
        Promise.resolve(receipt(commandIdOf(params))),
      ),
      'core.chat.archive': jest.fn((params: unknown) =>
        Promise.resolve(receipt(commandIdOf(params))),
      ),
      'core.chat.delete': jest.fn((params: unknown) =>
        Promise.resolve(receipt(commandIdOf(params))),
      ),
      'core.chat.create': jest.fn(() => Promise.reject(new Error('main'))),
      'core.chat.update': jest.fn(() => Promise.reject(new Error('main'))),
    };
    const routed = routeChatLifecycleInstructions(
      inProcess,
      (_scope, run) => run(),
      {
        route: () => 'daemon',
        platform: () => 'linux',
        workspaceType,
        fingerprints,
        daemon: daemonChatLifecycleWrites(() => Promise.resolve(client)),
      },
    );
    const activate = { type: 'chat.activate_tab', tabId: 'tab' };
    const unknownCause = (failure: unknown): unknown =>
      failure instanceof CanopyOperationError ? failure.runtimeCause : failure;
    try {
      // 1. The caller cancels after dispatch, before the reply.
      const first = hold();
      const abort = new AbortController();
      const cancelled = routed['core.chat.update'](envelope('sent', activate), {
        ...context('sent'),
        signal: abort.signal,
      }).catch((error: unknown) => error);
      await first.entered;
      abort.abort();
      const failure = await cancelled;
      expect(failure).toBeInstanceOf(CanopyOperationError);
      expect(unknownCause(failure)).toBeInstanceOf(CanopyOutcomeUnknownError);
      // The daemon never heard the cancel, and commits.
      proceed();
      await first.settled;
      expect(committed.get('sent')).toMatchObject({ outcome: 'applied' });
      // The key stays bound: other params under it conflict, unsent.
      await expect(
        routed['core.chat.update'](
          envelope('sent', { type: 'chat.mark_read', chatId: 'tab' }),
          context('sent'),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
      expect(calls).toBe(1);
      // The same-key replay reconciles to what the daemon committed.
      await expect(
        routed['core.chat.update'](envelope('sent', activate), context('sent')),
      ).resolves.toEqual(committed.get('sent'));
      expect(committed.size).toBe(1);

      // 2. The session tears down after dispatch, before the reply.
      const second = hold();
      const torn = routed['core.chat.update'](
        envelope('torn', activate),
        context('torn'),
      ).catch((error: unknown) => error);
      await second.entered;
      await client.close();
      expect(unknownCause(await torn)).toBeInstanceOf(
        CanopyOutcomeUnknownError,
      );
      proceed();
      await second.settled;
      client = await connect();
      await expect(
        routed['core.chat.update'](
          envelope('torn', { type: 'chat.mark_unread', chatId: 'tab' }),
          context('torn'),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
      await expect(
        routed['core.chat.update'](envelope('torn', activate), context('torn')),
      ).resolves.toEqual(committed.get('torn'));

      // 3. A cancel before sending is definite: nothing ran, the key is free.
      const early = new AbortController();
      early.abort();
      await expect(
        routed['core.chat.update'](envelope('early', activate), {
          ...context('early'),
          signal: early.signal,
        }),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      await expect(
        routed['core.chat.update'](
          envelope('early', { type: 'chat.mark_read', chatId: 'tab' }),
          context('early'),
        ),
      ).resolves.toMatchObject({ commandId: 'early', outcome: 'applied' });
      expect(inProcess['core.chat.update']).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await Promise.all(sessions.map((session) => session.close()));
      await runtime.shutdown('test');
    }
  });

  it('keeps a legacy command with trusted execution options in Electron main', async () => {
    const { port, command } = makePort();
    const adapter = createCoreChatCommandAdapter(() => port);
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'legacy',
      projectId: 'project',
      worktreeId: 'worktree',
      command: { type: 'chat.activate_tab', tabId: 'tab' },
    };
    const first = harness();
    first.inProcess['core.chat.update'].mockImplementation((params) =>
      adapter.instructions['core.chat.update'](params),
    );
    await dispatchTrustedChatCommand(request, {
      port,
      caller,
      executionOptions: { remoteController: true },
      instruction: (name, params) =>
        first.routed[name === 'core.chat.create' ? name : 'core.chat.update'](
          params,
          context(commandIdOf(params)),
        ),
    });
    expect(first.write).not.toHaveBeenCalled();
    expect(command).toHaveBeenCalledWith(request, { remoteController: true });

    // Without execution options the same command goes to the daemon.
    const second = harness();
    await dispatchTrustedChatCommand(
      { ...request, commandId: 'legacy-2' },
      {
        port,
        caller,
        instruction: (name, params) =>
          second.routed[
            name === 'core.chat.create' ? name : 'core.chat.update'
          ](params, context(commandIdOf(params))),
      },
    );
    expect(second.write).toHaveBeenCalledTimes(1);
  });

  it('never commits a daemon-routed legacy command through the port at shutdown', async () => {
    const { port, command } = makePort();
    setChatLifecycleDaemonProbe(
      chatLifecycleRoutesToDaemon({
        route: () => 'daemon',
        platform: () => 'linux',
        workspaceType,
      }),
    );
    const request: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'quit',
      projectId: 'project',
      worktreeId: 'worktree',
      command: { type: 'chat.activate_tab', tabId: 'tab' },
    };
    // Shutting down before dispatch, and the daemon call refused meanwhile.
    for (const refusal of [canopyUnavailableError(), canopyCancelledError()])
      await expect(
        dispatchTrustedChatCommand(request, {
          port,
          caller,
          isShuttingDown: () => true,
          instruction: (): Promise<ChatCommandResult> =>
            Promise.reject(refusal),
        }),
      ).rejects.toBe(refusal);
    expect(command).not.toHaveBeenCalled();

    // A main-retained command still reaches the port at shutdown.
    await dispatchTrustedChatCommand(
      {
        ...request,
        commandId: 'quit-auto-archive',
        command: {
          type: 'chat.patch_tab_settings',
          tabId: 'tab',
          patch: { autoArchive: true },
        },
      },
      {
        port,
        caller,
        isShuttingDown: () => true,
        instruction: (): Promise<ChatCommandResult> =>
          Promise.reject(canopyUnavailableError()),
      },
    );
    expect(command).toHaveBeenCalledTimes(1);
  });

  it('CAN-9908: answers owner.chat.modelChange.prepare with live publish-guard revocation', async () => {
    const {
      answerChatModelChangeOwnerRequest,
      createElectronChatModelChangeOwnerHost,
      registerChatModelChangePublishGuard,
    } = await import('../chat-model-change-owner-responder');
    let paired = true;
    const guard = registerChatModelChangePublishGuard({
      canCommit: () => paired,
    });
    const host = createElectronChatModelChangeOwnerHost();
    try {
      const makeEnvelope = (): {
        request: {
          action: 'owner.chat.modelChange.prepare';
          projectId: string;
          worktreeId: string;
          chatId: string;
          model: null;
          providerType: 'claude';
          publishGuardId: string;
        };
      } => ({
        request: {
          action: 'owner.chat.modelChange.prepare',
          projectId: 'project',
          worktreeId: 'worktree',
          chatId: 'chat-1',
          model: null,
          providerType: 'claude',
          publishGuardId: guard.id,
        },
      });
      const allowedAnswer = await answerChatModelChangeOwnerRequest(
        makeEnvelope(),
        host,
      );
      expect(allowedAnswer).toMatchObject({
        result: {
          status: 'owner',
          value: { kind: 'chat.modelChange.prepare', allowed: true },
        },
      });

      paired = false;
      const revokedAnswer = await answerChatModelChangeOwnerRequest(
        makeEnvelope(),
        host,
      );
      expect(revokedAnswer).toMatchObject({
        result: {
          status: 'owner',
          value: { kind: 'chat.modelChange.prepare', allowed: false },
        },
      });
    } finally {
      guard.dispose();
    }
  });

  it('refuses a routed command whose idempotency key differs from its id', async () => {
    const { write, routed } = harness();
    await expect(
      routed['core.chat.update'](
        envelope('k1', { type: 'chat.activate_tab', tabId: 'tab' }),
        context('other'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(write).not.toHaveBeenCalled();
    expect(
      daemonRoutedLifecycle(
        'core.chat.update',
        envelope('k2', { type: 'chat.activate_tab', tabId: 'tab' }),
        workspaceType,
      ),
    ).toMatchObject({
      operation: 'core.chat.update',
      params: { commandId: 'k2' },
    });
  });
});

describe('daemon chat lifecycle route through the desktop dispatcher (CAN-9199 S28)', () => {
  type Receipt = CanopyInstructionResult<'core.chat.update'>;
  const params = (
    commandId: string,
    action: Record<string, unknown>,
  ): CanopyDispatcherInstructionParamsInput<
    DesktopInstructionDefinitions,
    'core.chat.update'
  > =>
    CoreChatUpdateParamsSchema.parse({
      projectId: 'project',
      worktreeId: 'worktree',
      commandId,
      action,
      _meta: { idempotencyKey: commandId },
    });
  const activate = { type: 'chat.activate_tab', tabId: 'tab' };
  const markRead = { type: 'chat.mark_read', chatId: 'tab' };
  const unknown = {
    kind: 'unavailable',
    message: 'The outcome is unknown.',
    retry: { kind: 'never' },
  };
  const flush = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));

  afterEach(() => setChatLifecycleDaemonProbe(null));

  it('answers a cancel or deadline after send as outcome unknown with the key bound, and a cancel before send as cancelled with the key free', async () => {
    const { port, command } = makePort();
    setChatStateCommandPort(port);
    // The daemon: commits whatever reaches it, including after the caller
    // has given up, and replays a committed key's receipt.
    const committed = new Map<string, Receipt>();
    let mode: 'reply' | 'hang_after_send' | 'hang_before_send' = 'reply';
    let entered: () => void = () => undefined;
    const commit = (commandId: string): Receipt => {
      const prior = committed.get(commandId);
      if (prior) return prior;
      const done: Receipt = {
        commandId,
        revision: 50 + committed.size,
        outcome: 'applied',
      };
      committed.set(commandId, done);
      return done;
    };
    const write = jest.fn<
      ReturnType<DaemonChatLifecycleWrites['write']>,
      Parameters<DaemonChatLifecycleWrites['write']>
    >(async (routed, attempt, signal) => {
      attempt.markReached();
      const { commandId } = routed.params;
      if (mode === 'reply') {
        attempt.markDispatched();
        return commit(commandId);
      }
      const sent = mode === 'hang_after_send';
      if (sent) attempt.markDispatched();
      entered();
      await new Promise<void>((resolve) =>
        signal?.addEventListener('abort', () => resolve(), { once: true }),
      );
      // The caller's cancel never reaches a daemon that already has it.
      if (sent) commit(commandId);
      throw canopyCancelledError();
    });
    const runtime = createDesktopRuntime({
      chatCommandPort: port,
      chatLifecycleRoute: {
        route: () => 'daemon',
        platform: () => 'linux',
        workspaceType: () => 'single-repo',
        daemon: { write },
      },
    });
    const call = (
      commandId: string,
      action: Record<string, unknown>,
      options: { signal?: AbortSignal; deadlineAt?: string } = {},
    ): Promise<unknown> =>
      runtime.instruction('core.chat.update', params(commandId, action), {
        caller,
        metadata: {
          idempotencyKey: commandId,
          ...(options.deadlineAt && { deadlineAt: options.deadlineAt }),
        },
        ...(options.signal && { signal: options.signal }),
      });
    const hang = (next: typeof mode): Promise<void> => {
      mode = next;
      return new Promise<void>((resolve) => {
        entered = resolve;
      });
    };
    try {
      // 1. The caller cancels after the write left Electron main.
      const sent = hang('hang_after_send');
      const abort = new AbortController();
      const cancelled = call('sent', activate, { signal: abort.signal }).catch(
        (error: unknown) => error,
      );
      await sent;
      abort.abort();
      const failure = await cancelled;
      expect(failure).toBeInstanceOf(CanopyOperationError);
      expect(Reflect.get(Object(failure), 'payload')).toEqual(unknown);
      await flush();
      expect(committed.has('sent')).toBe(true);
      // The key stays bound: other params under it conflict, unsent.
      mode = 'reply';
      await expect(call('sent', markRead)).rejects.toMatchObject({
        payload: { kind: 'conflict' },
      });
      expect(write).toHaveBeenCalledTimes(1);
      // The same-key replay reconciles to what the daemon committed.
      await expect(call('sent', activate)).resolves.toEqual(
        committed.get('sent'),
      );

      // 2. The caller's deadline passes after the write left.
      const late = hang('hang_after_send');
      const expired = call('late', activate, {
        deadlineAt: new Date(Date.now() + 200).toISOString(),
      }).catch((error: unknown) => error);
      await late;
      expect(Reflect.get(Object(await expired), 'payload')).toEqual(unknown);
      await flush();
      mode = 'reply';
      await expect(call('late', markRead)).rejects.toMatchObject({
        payload: { kind: 'conflict' },
      });
      await expect(call('late', activate)).resolves.toEqual(
        committed.get('late'),
      );

      // 3. A cancel before the write leaves is definite: the key is free.
      const early = hang('hang_before_send');
      const stop = new AbortController();
      const stopped = call('early', activate, { signal: stop.signal }).catch(
        (error: unknown) => error,
      );
      await early;
      stop.abort();
      expect(await stopped).toMatchObject({ payload: { kind: 'cancelled' } });
      await flush();
      expect(committed.has('early')).toBe(false);
      mode = 'reply';
      await expect(call('early', markRead)).resolves.toMatchObject({
        commandId: 'early',
        outcome: 'applied',
      });
      expect(command).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
      setChatStateCommandPort(null);
    }
  });

  it('answers a reply committed after the deadline but before its timer fires as outcome unknown, not deadline_exceeded', async () => {
    const { port } = makePort();
    setChatStateCommandPort(port);
    const committed = new Map<string, Receipt>();
    const startedAt = Date.now();
    const deadlineAt = startedAt + 60_000;
    // A controlled clock: the deadline timer (60 s away in real time) never
    // fires, while the dispatcher's own clock reads have passed it.
    let now = startedAt;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const write = jest.fn<
      ReturnType<DaemonChatLifecycleWrites['write']>,
      Parameters<DaemonChatLifecycleWrites['write']>
    >((routed, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      const { commandId } = routed.params;
      const prior = committed.get(commandId);
      if (prior) return Promise.resolve(prior);
      // The daemon commits; its reply arrives once the deadline has passed.
      now = deadlineAt + 1;
      const done: Receipt = { commandId, revision: 70, outcome: 'applied' };
      committed.set(commandId, done);
      return Promise.resolve(done);
    });
    const runtime = createDesktopRuntime({
      chatCommandPort: port,
      chatLifecycleRoute: {
        route: () => 'daemon',
        platform: () => 'linux',
        workspaceType: () => 'single-repo',
        daemon: { write },
      },
    });
    try {
      const failure = await runtime
        .instruction('core.chat.update', params('tardy', activate), {
          caller,
          metadata: {
            idempotencyKey: 'tardy',
            deadlineAt: new Date(deadlineAt).toISOString(),
          },
        })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CanopyOperationError);
      expect(Reflect.get(Object(failure), 'payload')).toEqual(unknown);
      expect(committed.has('tardy')).toBe(true);
      // The same-key replay reconciles to what the daemon committed.
      now = startedAt;
      await expect(
        runtime.instruction('core.chat.update', params('tardy', activate), {
          caller,
          metadata: { idempotencyKey: 'tardy' },
        }),
      ).resolves.toEqual(committed.get('tardy'));
    } finally {
      clock.mockRestore();
      await runtime.shutdown();
      setChatStateCommandPort(null);
    }
  });
});

// CAN-9199 B2-B: desktop routes of the live session operations.
registerDaemonChatSessionsRouteSuite();
registerDaemonHostSendRouteSuite();
// CAN-9912 L6: PR status bar chats under the daemon route.
registerDaemonBuiltinGhChatRouteSuite();

describe('daemon-only chat state port and the main chat queue gate (CAN-9199 CQ-1)', () => {
  const receipt = (
    commandId: string,
  ): { commandId: string; revision: number; outcome: 'applied' } => ({
    commandId,
    revision: 4,
    outcome: 'applied' as const,
  });

  it('sends queue force and input delivery actions to core-daemon whole and never to main', async () => {
    const { port, command } = makePort();
    const instruction = jest.fn(
      (_name: string, params: unknown): Promise<unknown> =>
        Promise.resolve(receipt((params as { commandId: string }).commandId)),
    );
    const daemonOnly: DispatchChatCommandOptions = {
      port,
      caller,
      daemonOnly: true,
      instruction,
    };
    const force: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'cq1-force',
      projectId: SCOPE.projectId,
      worktreeId: SCOPE.worktreeId,
      command: {
        type: 'chat.force_queued_message',
        chatId: 'chat-1',
        queuedMessageId: 'q-1',
      },
    };
    await expect(
      dispatchTrustedChatCommand(force, daemonOnly),
    ).resolves.toEqual(receipt('cq1-force'));
    expect(instruction).toHaveBeenLastCalledWith(
      'core.chat.queue.entry.force',
      expect.objectContaining({ commandId: 'cq1-force', entryId: 'q-1' }),
      expect.objectContaining({ metadata: { idempotencyKey: 'cq1-force' } }),
    );

    const delivery = envelope(action(), 'cq1-delivery');
    await expect(
      dispatchTrustedChatCommand(delivery, daemonOnly),
    ).resolves.toMatchObject({ commandId: 'cq1-delivery', outcome: 'applied' });
    expect(instruction).toHaveBeenLastCalledWith(
      'core.chat.inputDelivery.action',
      coreParams(action(), 'cq1-delivery'),
      expect.objectContaining({ caller }),
    );
    expect(command).not.toHaveBeenCalled();
  });

  it('refuses, without main, a command core-daemon cannot take whole', async () => {
    const { port, command } = makePort();
    const instruction = jest.fn();
    const daemonOnly: DispatchChatCommandOptions = {
      port,
      caller,
      daemonOnly: true,
      instruction,
    };
    const refused: ChatCommandRequest[] = [
      {
        schemaVersion: 1,
        commandId: 'cq1-unrouted',
        projectId: SCOPE.projectId,
        worktreeId: SCOPE.worktreeId,
        command: {
          type: 'chat.dismiss_question',
          chatId: 'chat-1',
          questionId: 'q',
        },
      },
      // A standard send still carries host state the daemon route refuses.
      {
        schemaVersion: 1,
        commandId: 'cq1-send',
        projectId: SCOPE.projectId,
        worktreeId: SCOPE.worktreeId,
        command: {
          type: 'chat.send_message',
          chatId: 'chat-1',
          userMessageId: 'msg-1',
          text: 'hello',
          attachmentPaths: ['/host/only/a.png'],
        },
      },
      {
        schemaVersion: 1,
        commandId: 'cq1-portal-force',
        projectId: SCOPE.projectId,
        worktreeId: SCOPE.worktreeId,
        origin: 'portal',
        command: {
          type: 'chat.force_queued_message',
          chatId: 'chat-1',
          queuedMessageId: 'q-1',
        },
      },
    ];
    for (const request of refused) {
      await expect(
        dispatchTrustedChatCommand(request, daemonOnly),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    }
    expect(instruction).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });

  it('builds no main chat queue once compiled rows route chats to core-daemon', async () => {
    for (const route of ['in_process', 'daemon'] as const) {
      await jest.isolateModulesAsync(async () => {
        jest.doMock(
          '@canopy/desktop-shared/node/agent-host-route/selector',
          () => ({
            selectAgentHostRoute: (): string => route,
          }),
        );
        const { getChatQueueService, isMainChatQueueAdmitted } =
          await import('../../services/chat-queue-service');
        const { StorageWriteRefusedError } =
          await import('@canopy/core-runtime/storage');
        expect(isMainChatQueueAdmitted()).toBe(route === 'in_process');
        if (route === 'in_process') {
          expect(getChatQueueService()).toBe(getChatQueueService());
          return;
        }
        let refusal: unknown;
        try {
          getChatQueueService();
        } catch (error) {
          refusal = error;
        }
        expect(refusal).toBeInstanceOf(StorageWriteRefusedError);
        expect(refusal).toMatchObject({
          namespaceId: 'chat_storage_v2',
          writer: 'electron_main',
          reason: 'daemon_owned',
        });
        // Refused every time, never built on a later call.
        expect(() => getChatQueueService()).toThrow(StorageWriteRefusedError);
      });
    }
  });
});

describe('daemon chat route admission (CAN-9199 CQ-2a)', () => {
  const scope = { workspaceId: 'project-1', worktreeId: 'worktree-1' };
  const window = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop' as const,
    grants: ['core.chat.read' as const, 'core.chat.write' as const],
  };
  const desktopMain = { ...window, clientInstanceId: 'desktop-main:advisor' };
  const remote = remoteBridgeCaller(
    { controllerDeviceId: 'phone', bridgeId: 4 },
    ['core.chat.read', 'core.chat.write'],
  );
  const portal = {
    ...window,
    principalId: 'portal-user',
    clientInstanceId: 'portal:1',
    interfaceKind: 'portal' as const,
  };
  const cli = {
    ...window,
    clientInstanceId: 'cli:1',
    interfaceKind: 'cli' as const,
  };
  const foreign = { ...window, authorityId: 'remote-authority' };
  const otherRenderer = {
    ...window,
    principalId: 'local-desktop-renderer:other',
    clientInstanceId: 'renderer-relay:cq2a',
  };
  const context = (caller: unknown, key?: string): never =>
    ({
      caller,
      metadata: key === undefined ? {} : { idempotencyKey: key },
      signal: new AbortController().signal,
    }) as never;
  const passThrough = <T>(_scope: unknown, run: () => Promise<T>): Promise<T> =>
    run();
  const routed = {
    route: (): 'daemon' => 'daemon',
    platform: (): 'win32' => 'win32',
  };
  const receipt = { commandId: 'c', revision: 1, outcome: 'applied' };

  /** Every routed chat write and read, with spies on what reaches the daemon. */
  async function harness(): Promise<{
    opened: [string, readonly string[]][];
    instruction: jest.Mock;
    query: jest.Mock;
    daemonWrites: jest.Mock;
    inProcess: jest.Mock;
    writes: [string, (caller: unknown) => Promise<unknown>][];
    reads: [string, (caller: unknown) => Promise<unknown>][];
  }> {
    const live = await import('../daemon-chat-live-turns-route');
    const sessions = await import('../daemon-chat-sessions-route');
    const reset = await import('../daemon-chat-lifecycle-instructions-route');
    const queue = await import('../daemon-chat-queue-route');
    const messaging = await import('../daemon-chat-messaging-route');
    const opened: [string, readonly string[]][] = [];
    const instruction = jest.fn((name: string) =>
      Promise.resolve(
        name === 'core.chat.turn.resume'
          ? { disposition: 'stale' }
          : name === 'core.chat.session.destroy'
            ? { destroyed: true }
            : name === 'core.chat.transientRetry.cancel'
              ? { cancelled: false }
              : receipt,
      ),
    );
    const query = jest.fn(() =>
      Promise.resolve({ snapshots: [], activeChatIds: [], sessions: [] }),
    );
    const openSession = jest.fn(
      (clientInstanceId: string, grants: readonly string[]) => {
        opened.push([clientInstanceId, grants]);
        return Promise.resolve({ instruction, query } as never);
      },
    );
    const daemonWrites = jest.fn(
      (
        _params: unknown,
        attempt: { markReached(): void; markDispatched(): void },
      ) => {
        attempt.markReached();
        attempt.markDispatched();
        return Promise.resolve(receipt as never);
      },
    );
    const inProcess = jest.fn(() => Promise.resolve('in-process'));
    const options = { ...routed, openSession } as never;
    const liveTurns = live.routeChatLiveTurnInstructions(
      {
        'core.chat.queue.entry.force': inProcess,
        'core.chat.inputDelivery.action': inProcess,
        'core.chat.question.respond': inProcess,
      } as never,
      passThrough,
      options,
    );
    const resume = live.routeChatTurnResumeInstruction(options);
    const snapshot = live.routeChatQueueSnapshotQuery(options);
    const sessionOps = sessions.routeChatSessionOperations(options);
    const resetOwner = reset.routeChatResetToPoint({
      ...routed,
      session: () => Promise.resolve({ instruction } as never),
    });
    const queueOps = queue.routeChatQueueInstructions(
      {
        'core.chat.queue.entry.cancel': inProcess,
        'core.chat.queue.entry.update': inProcess,
      } as never,
      passThrough,
      { ...routed, daemon: { cancel: daemonWrites, update: daemonWrites } },
    );
    const send = messaging.routeChatMessagingInstructions(
      { 'core.chat.message.send': inProcess } as never,
      passThrough,
      { ...routed, daemon: { send: daemonWrites } },
    );
    const keyed = (key: string): Record<string, unknown> => ({
      scope,
      commandId: key,
      chatId: 'chat-1',
      _meta: { idempotencyKey: key },
    });
    const target = { scope, chatId: 'chat-1' };
    const call =
      (
        handler: ((params: never, context: never) => unknown) | undefined,
        params: unknown,
        key?: string,
      ) =>
      // Async, so a handler's synchronous refusal still rejects.
      async (caller: unknown): Promise<unknown> =>
        await handler?.(params as never, context(caller, key));
    return {
      opened,
      instruction,
      query,
      daemonWrites,
      inProcess,
      writes: [
        [
          'core.chat.queue.entry.force',
          call(
            liveTurns['core.chat.queue.entry.force'],
            { ...keyed('cq2a-force'), entryId: 'admission:msg-1' },
            'cq2a-force',
          ),
        ],
        [
          'core.chat.inputDelivery.action',
          call(
            liveTurns['core.chat.inputDelivery.action'],
            {
              ...keyed('cq2a-row'),
              rowId: 'row-1',
              rowRevision: 1,
              action: 'dismiss',
            },
            'cq2a-row',
          ),
        ],
        [
          'core.chat.question.respond',
          call(liveTurns['core.chat.question.respond'], {
            chatId: 'chat-1',
            questionId: 'question-1',
            dismissed: true,
          }),
        ],
        [
          'core.chat.turn.resume',
          call(resume, { ...target, userMessageId: 'msg-1' }),
        ],
        [
          'core.chat.session.destroy',
          call(sessionOps.instructions['core.chat.session.destroy'], target),
        ],
        [
          'core.chat.transientRetry.cancel',
          call(
            sessionOps.instructions['core.chat.transientRetry.cancel'],
            target,
          ),
        ],
        [
          'core.chat.resetToPoint',
          call(resetOwner, { ...target, userMessageId: 'msg-1' }),
        ],
        [
          'core.chat.queue.entry.cancel',
          call(
            queueOps['core.chat.queue.entry.cancel'],
            { ...keyed('cq2a-cancel'), entryId: 'admission:msg-1' },
            'cq2a-cancel',
          ),
        ],
        [
          'core.chat.queue.entry.update',
          call(
            queueOps['core.chat.queue.entry.update'],
            {
              ...keyed('cq2a-move'),
              entryId: 'admission:msg-1',
              mutation: { kind: 'move', beforeEntryId: 'admission:msg-2' },
            },
            'cq2a-move',
          ),
        ],
        [
          'core.chat.message.send',
          call(
            send['core.chat.message.send'],
            { ...keyed('cq2a-send'), messageId: 'msg-3', text: 'Hi' },
            'cq2a-send',
          ),
        ],
      ],
      reads: [
        [
          'core.chat.sessions.active.list',
          call(sessionOps.queries['core.chat.sessions.active.list'], { scope }),
        ],
        [
          'core.chat.session.contextUsage.get',
          call(
            sessionOps.queries['core.chat.session.contextUsage.get'],
            target,
          ),
        ],
        [
          'core.chat.transientRetry.snapshot.get',
          call(sessionOps.queries['core.chat.transientRetry.snapshot.get'], {}),
        ],
        ['core.chat.queue.snapshot.get', call(snapshot, { scope })],
      ],
    };
  }

  it('refuses every routed chat write from a caller it cannot vouch for before any daemon call', async () => {
    const routes = await harness();
    for (const caller of [remote, portal, cli, foreign, otherRenderer])
      for (const [operation, invoke] of routes.writes)
        await expect(invoke(caller)).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            details: {
              reason:
                caller === remote
                  ? 'remote_authorization_unbound'
                  : 'caller_unbound',
              operation,
            },
          },
        });
    // Ruling 17:46 Q2: a remote device's reads are refused too.
    for (const caller of [remote, cli, foreign])
      for (const [operation, invoke] of routes.reads)
        await expect(invoke(caller)).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            details: {
              reason:
                caller === remote
                  ? 'remote_authorization_unbound'
                  : 'caller_unbound',
              operation,
            },
          },
        });
    expect(routes.opened).toEqual([]);
    expect(routes.instruction).not.toHaveBeenCalled();
    expect(routes.query).not.toHaveBeenCalled();
    expect(routes.daemonWrites).not.toHaveBeenCalled();
    expect(routes.inProcess).not.toHaveBeenCalled();

    // Under in_process every route stays in process, whoever calls.
    const live = await import('../daemon-chat-live-turns-route');
    const inProcess = jest.fn(() => Promise.resolve('in-process'));
    const local = live.routeChatLiveTurnInstructions(
      { 'core.chat.queue.entry.force': inProcess } as never,
      passThrough,
      { route: () => 'in_process', platform: () => 'win32' },
    );
    await expect(
      local['core.chat.queue.entry.force']?.(
        {
          scope,
          commandId: 'k',
          chatId: 'chat-1',
          entryId: 'admission:msg-1',
          _meta: { idempotencyKey: 'k' },
        },
        context(remote, 'k'),
      ),
    ).resolves.toBe('in-process');
  });

  it("serves this computer's windows and main features, on write sessions for writes and the read-only session for every read", async () => {
    for (const caller of [window, desktopMain]) {
      const routes = await harness();
      for (const [, invoke] of routes.writes) await invoke(caller);
      const writeSessions = new Set(routes.opened.map(([id]) => id));
      const called = routes.instruction.mock.calls as unknown as [string][];
      expect(called.map(([name]) => name)).toEqual([
        'core.chat.queue.entry.force',
        'core.chat.inputDelivery.action',
        'core.chat.question.respond',
        'core.chat.turn.resume',
        'core.chat.session.destroy',
        'core.chat.transientRetry.cancel',
        'core.chat.resetToPoint',
      ]);
      expect(routes.daemonWrites).toHaveBeenCalledTimes(3);
      expect(routes.inProcess).not.toHaveBeenCalled();
      // A read never opens a session holding core.chat.write, this
      // computer's own queue snapshot included.
      routes.opened.length = 0;
      for (const [, invoke] of routes.reads) {
        await invoke(caller);
        expect(routes.opened.at(-1)).toEqual([
          'electron-main:chat-reads',
          ['core.chat.read'],
        ]);
        expect(writeSessions.has(routes.opened.at(-1)?.[0] ?? '')).toBe(false);
      }
    }
  });

  it('reads for Portal on a read-only session, so it gets no host paths', async () => {
    const routes = await harness();
    for (const [, invoke] of routes.reads) await invoke(portal);
    expect(routes.query).toHaveBeenCalledTimes(4);
    expect(routes.opened.length).toBeGreaterThan(0);
    for (const [, grants] of routes.opened)
      expect(grants).toEqual(['core.chat.read']);
    expect(routes.opened.map(([id]) => id)).toContain(
      'electron-main:chat-reads',
    );
  });

  it('opens only the client id and grants pairs develop already opens (CAN-10106 socket delta 0)', async () => {
    // Daemon connections are keyed by client id and grants: a new pair is a
    // new socket. Reads share the chat read route's electron-main:chat-reads
    // session; writes keep each route's own session and grants.
    const existing = new Set([
      JSON.stringify(['electron-main:chat-reads', ['core.chat.read']]),
      JSON.stringify([
        'electron-main:chat-live-turns',
        ['core.chat.read', 'core.chat.write'],
      ]),
      JSON.stringify([
        'electron-main:chat-sessions',
        ['core.chat.read', 'core.chat.write'],
      ]),
    ]);
    const seen = new Set<string>();
    for (const caller of [window, desktopMain]) {
      const routes = await harness();
      for (const [, invoke] of routes.writes) await invoke(caller);
      for (const [, invoke] of routes.reads) await invoke(caller);
      for (const pair of routes.opened) seen.add(JSON.stringify(pair));
    }
    const routes = await harness();
    for (const [, invoke] of routes.reads) await invoke(portal);
    for (const pair of routes.opened) seen.add(JSON.stringify(pair));
    // Every route opens a pair develop has, and each of develop's is used.
    expect([...seen].sort()).toEqual([...existing].sort());
  });

  it("reads the channel queue snapshot and a question's lookup on the read-only pair (CAN-10106 socket delta 0)", async () => {
    const live = await import('../daemon-chat-live-turns-route');
    const opened: [string, readonly string[]][] = [];
    const query = jest.fn(() =>
      Promise.resolve({ snapshots: [], pendingQuestions: [] }),
    );
    const options = {
      ...routed,
      openSession: (clientInstanceId: string, grants: readonly string[]) => {
        opened.push([clientInstanceId, grants]);
        return Promise.resolve({ instruction: jest.fn(), query } as never);
      },
    } as never;
    const chat = { projectId: 'project-1', worktreeId: 'worktree-1' };
    // chat:queue-get-snapshot and the main queue push read here.
    await expect(
      live.readDaemonChatQueueSnapshot(chat, options),
    ).resolves.toEqual([]);
    await expect(
      live.respondDaemonChatQuestion(
        { requestId: 'question-1', chats: [chat] },
        options,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
    expect(query).toHaveBeenCalledTimes(2);
    expect(opened).toEqual([
      ['electron-main:chat-reads', ['core.chat.read']],
      ['electron-main:chat-reads', ['core.chat.read']],
    ]);
  });

  it('admits the local agent callers by exact shape and refuses every near miss, remote or unknown agent caller (Ruling 18:49)', async () => {
    const agent = (clientInstanceId: string): typeof window => ({
      ...window,
      clientInstanceId,
      interfaceKind: 'mcp' as never,
      grants: ['core.chat.write' as const],
    });
    for (const id of [
      'agent-chat-steer',
      'agent-chat-send',
      'agent-chat-creation',
    ]) {
      const routes = await harness();
      for (const [, invoke] of routes.writes) await invoke(agent(id));
      expect(routes.instruction).toHaveBeenCalledTimes(7);
      expect(routes.daemonWrites).toHaveBeenCalledTimes(3);
    }
    const refused = (
      reason: 'caller_unbound' | 'remote_authorization_unbound',
    ): Record<string, unknown> => ({
      payload: {
        kind: 'capability_unavailable',
        message: 'This caller cannot use the daemon chat host.',
        details: { reason },
      },
    });
    const routes = await harness();
    for (const [caller, reason] of [
      // Near misses: the right id on another interface, a lookalike id, another
      // principal or authority.
      [
        { ...agent('agent-chat-steer'), interfaceKind: 'desktop' },
        'caller_unbound',
      ],
      [agent('agent-chat-steer-2'), 'caller_unbound'],
      [agent(' agent-chat-send'), 'caller_unbound'],
      [
        { ...agent('agent-chat-send'), principalId: 'agent-user' },
        'caller_unbound',
      ],
      [
        { ...agent('agent-chat-send'), authorityId: 'remote-authority' },
        'caller_unbound',
      ],
      // A remote device with an admitted agent id stays refused (Q2).
      [
        { ...agent('agent-chat-send'), principalId: 'remote-device:phone' },
        'remote_authorization_unbound',
      ],
      [
        remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 4 }, [
          'core.chat.write',
        ]),
        'remote_authorization_unbound',
      ],
      // An unknown agent caller.
      [agent('agent-action:chat-1'), 'caller_unbound'],
      [agent('desktop-main:agent'), 'caller_unbound'],
    ] as const)
      for (const [, invoke] of routes.writes)
        await expect(invoke(caller)).rejects.toMatchObject(refused(reason));
    expect(routes.instruction).not.toHaveBeenCalled();
    expect(routes.daemonWrites).not.toHaveBeenCalled();
    expect(routes.opened).toEqual([]);
  });

  it('admits agent-chat-creation by its own exact shape, and refuses its near misses (Ruling 19:17)', async () => {
    const creation = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'agent-chat-creation',
      authorityId: 'local-desktop',
      interfaceKind: 'mcp' as const,
      grants: ['core.chat.write' as const],
    };
    // Admitted: main's agent chat creation, exactly as it mints its caller.
    const admitted = await harness();
    for (const [, invoke] of admitted.writes) await invoke(creation);
    expect(admitted.instruction).toHaveBeenCalledTimes(7);
    expect(admitted.daemonWrites).toHaveBeenCalledTimes(3);
    // Near misses: a lookalike id, and the right id on the desktop interface.
    const refused = await harness();
    for (const caller of [
      { ...creation, clientInstanceId: 'agent-chat-creation-2' },
      { ...creation, interfaceKind: 'desktop' as const },
    ])
      for (const [, invoke] of refused.writes)
        await expect(invoke(caller)).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            message: 'This caller cannot use the daemon chat host.',
            details: { reason: 'caller_unbound' },
          },
        });
    expect(refused.instruction).not.toHaveBeenCalled();
    expect(refused.daemonWrites).not.toHaveBeenCalled();
  });

  it("enforces a reader's projection on the routed queue snapshot through the real transport, even from a daemon that over-shares host paths", async () => {
    const { CORE_QUERY_DEFINITIONS } =
      await import('@canopy/protocol/canopy-core');
    const live = await import('../daemon-chat-live-turns-route');
    const row = {
      id: 'q-1',
      text: 'Next',
      enqueuedAtMs: 1,
      attachmentPaths: ['/host/only/a.png'],
      fileReferences: [
        { displayPath: 'src/a.ts', absolutePath: '/host/only/src/a.ts' },
      ],
      attachmentPromptContexts: [{ path: '/host/only/ctx.md' }],
    };
    // A daemon that answers every session with host paths, whatever its grant.
    const runtime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'cq2a-proj',
        hostId: 'local',
        authorityId: 'cq2a',
      },
      modules: [
        defineRuntimeModule({
          name: 'core.chat.cq2a-projection-test',
          plane: 'core',
          definitions: {
            queries: {
              'core.chat.queue.snapshot.get':
                CORE_QUERY_DEFINITIONS['core.chat.queue.snapshot.get'],
            },
            instructions: {},
            streams: {},
          },
          handlers: {
            queries: {
              'core.chat.queue.snapshot.get': () =>
                Promise.resolve({
                  snapshots: [
                    {
                      projectId: 'project-1',
                      worktreeId: 'worktree-1',
                      chatId: 'chat-1',
                      queue: [row],
                    },
                  ],
                }),
            },
            instructions: {},
            streams: {},
          },
        }),
      ],
      principalFor: () => 'interface',
      phaseDeadlineMs: 5_000,
    });
    await runtime.start();
    const auth = { secret: 'cq2a-projection', dataRootHash: '0'.repeat(64) };
    const served: { close(): Promise<void> }[] = [];
    const opened: [string, readonly string[]][] = [];
    const openSession = async (
      clientInstanceId: string,
      grants: readonly string[],
    ): Promise<never> => {
      opened.push([clientInstanceId, grants]);
      const [clientWire, serverWire] = duplexPair();
      const closed = new AbortController();
      serverWire.once('close', () => closed.abort());
      const chunks = serverWire[Symbol.asyncIterator]();
      served.push(
        serveCanopyControlStream({
          stream: {
            signal: closed.signal,
            read: async (): Promise<Uint8Array | null> => {
              const next = await chunks.next();
              if (next.done) return null;
              const value: unknown = next.value;
              if (!(value instanceof Uint8Array)) throw new Error('bytes');
              return value;
            },
            write: (bytes) =>
              new Promise<void>((resolve, reject) =>
                serverWire.write(bytes, (error) =>
                  error ? reject(error) : resolve(),
                ),
              ),
            close: (): Promise<void> => {
              serverWire.destroy();
              return Promise.resolve();
            },
          },
          auth,
          dispatcher: runtime.dispatcher,
          operations: runtime.operations,
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId,
            authorityId: 'cq2a',
            interfaceKind: 'desktop',
            // The daemon assigns main's proven peer its grants per
            // connection; the descriptor's grants never reach it.
            grants: ['core.chat.read', 'core.chat.write'] as never,
          },
          obligations: { hold: () => (): void => undefined },
          buildVersion: 'test',
        }),
      );
      return (await createCanopyClient({
        connection: await createCanopyFramedConnection(clientWire, {
          role: 'client',
          auth,
        }),
        clientName: 'cq2a-projection',
        clientVersion: '1',
        definitions: {
          queries: {
            'core.chat.queue.snapshot.get':
              CORE_QUERY_DEFINITIONS['core.chat.queue.snapshot.get'],
          },
          instructions: {},
          streams: {},
        },
      })) as never;
    };
    try {
      const snapshot = live.routeChatQueueSnapshotQuery({
        ...routed,
        openSession,
      });
      const read = async (
        caller: unknown,
      ): Promise<{ snapshots: { queue: Record<string, unknown>[] }[] }> => {
        const result: unknown = await snapshot({ scope }, context(caller));
        return result as { snapshots: { queue: Record<string, unknown>[] }[] };
      };
      // Portal and a read-only window get the non-writer projection.
      for (const caller of [
        portal,
        { ...window, grants: ['core.chat.read' as const] },
      ]) {
        const { snapshots } = await read(caller);
        expect(snapshots[0]?.queue).toEqual([
          { id: 'q-1', text: 'Next', enqueuedAtMs: 1, hasAttachments: true },
        ]);
      }
      // This computer's writer keeps the host rows, as in process.
      const { snapshots } = await read(window);
      expect(snapshots[0]?.queue).toEqual([row]);
      // Every read, the writer's included, rides the read-only pair.
      expect(opened).toEqual(
        Array.from({ length: 3 }, () => [
          'electron-main:chat-reads',
          ['core.chat.read'],
        ]),
      );
    } finally {
      await Promise.all(served.map((session) => session.close()));
      await runtime.shutdown('test');
    }
  });

  it("forwards a recovered row's admission:<id> as the daemon queue's admission-<id>", async () => {
    const routes = await harness();
    for (const [, invoke] of routes.writes) await invoke(window);
    const force = (
      routes.instruction.mock.calls as unknown as [string, unknown][]
    ).find(([name]) => name === 'core.chat.queue.entry.force');
    expect(force?.[1]).toMatchObject({ entryId: 'admission-msg-1' });
    const forwarded = routes.daemonWrites.mock.calls as unknown as [unknown][];
    expect(forwarded[0]?.[0]).toMatchObject({
      entryId: 'admission-msg-1',
    });
    expect(forwarded[1]?.[0]).toMatchObject({
      entryId: 'admission-msg-1',
      mutation: { kind: 'move', beforeEntryId: 'admission-msg-2' },
    });
  });
});

describe('main chat queue callers under the daemon route (CAN-9199 CQ-2c-0)', () => {
  const wire = { workspaceId: 'project-1', worktreeId: 'worktree-1' };
  const turnReader = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'desktop-main:agent-actions',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop' as const,
    grants: ['core.chat.read' as const],
  };
  const routed = {
    route: (): 'daemon' => 'daemon',
    platform: (): 'win32' => 'win32',
  };
  const context = (caller: unknown): never =>
    ({
      caller,
      metadata: {},
      signal: new AbortController().signal,
    }) as never;

  /** The desktop owner of the snapshot read over an injected daemon session. */
  async function snapshotRoute(answer: () => Promise<unknown>): Promise<{
    opened: [string, readonly string[]][];
    query: jest.Mock;
    handler: (params: unknown, caller: unknown) => Promise<unknown>;
  }> {
    const live = await import('../daemon-chat-live-turns-route');
    const opened: [string, readonly string[]][] = [];
    const query = jest.fn(answer);
    const handler = live.routeChatQueueSnapshotQuery({
      ...routed,
      openSession: (clientInstanceId: string, grants: readonly string[]) => {
        opened.push([clientInstanceId, grants]);
        return Promise.resolve({ query, instruction: jest.fn() } as never);
      },
    });
    return {
      opened,
      query,
      handler: async (params, caller): Promise<unknown> =>
        await handler(params as never, context(caller)),
    };
  }

  it("reads an agent action's turn from core-daemon as desktop-main:agent-actions and never builds main's queue", async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock(
        '@canopy/desktop-shared/node/agent-host-route/selector',
        () => ({
          selectAgentHostRoute: (): string => 'daemon',
        }),
      );
      const terminalTurn = jest.fn((): string | undefined => undefined);
      jest.doMock('../../integration/claude-terminal-session-service', () => ({
        getClaudeTerminalSessionService: (): {
          runningTurnUserMessageId: typeof terminalTurn;
        } => ({
          runningTurnUserMessageId: terminalTurn,
        }),
      }));
      const queueService = await import('../../services/chat-queue-service');
      const mainQueue = jest.spyOn(queueService, 'getChatQueueService');
      const { resolveDesktopTurnKey } =
        await import('../../agent-actions/desktop-environment-port');
      let answer: () => Promise<unknown> = () =>
        Promise.resolve({
          snapshots: [],
          runningTurns: [
            { chatId: 'chat-2', userMessageId: 'other-turn' },
            { chatId: 'chat-1', userMessageId: 'msg-running' },
          ],
        });
      const route = await snapshotRoute(() => answer());
      const runtime = {
        query: jest.fn(
          (name: string, params: unknown, options: { caller: unknown }) => {
            expect(name).toBe('core.chat.queue.snapshot.get');
            return route.handler(params, options.caller);
          },
        ),
        instruction: jest.fn(),
      };
      const call = (chatId: string): never =>
        ({ scope: { ...wire, chatId } }) as never;

      await expect(
        resolveDesktopTurnKey(call('chat-1'), () => runtime as never),
      ).resolves.toBe('chat-1:msg-running');
      expect(runtime.query).toHaveBeenCalledWith(
        'core.chat.queue.snapshot.get',
        { scope: wire, runningTurnsOnly: true },
        { caller: turnReader },
      );
      expect(route.query).toHaveBeenCalledWith(
        'core.chat.queue.snapshot.get',
        { scope: wire, runningTurnsOnly: true },
        expect.anything(),
      );
      // A read-only session of the live-turn route's existing main caller
      // (CQ-2a): the turn read never rides a write grant or a new caller.
      expect(route.opened).toEqual([
        ['electron-main:chat-reads', ['core.chat.read']],
      ]);
      expect(terminalTurn).not.toHaveBeenCalled();

      // No queued turn for the chat: the managed terminal's turn, as in process.
      terminalTurn.mockReturnValue('terminal-turn');
      await expect(
        resolveDesktopTurnKey(call('chat-3'), () => runtime as never),
      ).resolves.toBe('chat-3:terminal-turn');

      // An unreachable daemon reads as no queued turn; nothing falls back to
      // main's queue, and limited writes fail closed without a turn.
      terminalTurn.mockReturnValue(undefined);
      answer = (): Promise<unknown> =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'down',
            retry: { kind: 'same_request', delayMs: 1_000 },
          }),
        );
      await expect(
        resolveDesktopTurnKey(call('chat-1'), () => runtime as never),
      ).resolves.toBeUndefined();
      expect(mainQueue).not.toHaveBeenCalled();
    });
  });

  it("in process, reads the turn from main's own queue and never the dispatcher", async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock(
        '@canopy/desktop-shared/node/agent-host-route/selector',
        () => ({
          selectAgentHostRoute: (): string => 'in_process',
        }),
      );
      const queueService = await import('../../services/chat-queue-service');
      jest.spyOn(queueService, 'getChatQueueService').mockReturnValue({
        runningTurnUserMessageId: () => 'main-turn',
      } as never);
      const { resolveDesktopTurnKey } =
        await import('../../agent-actions/desktop-environment-port');
      const runtime = { query: jest.fn(), instruction: jest.fn() };
      await expect(
        resolveDesktopTurnKey(
          { scope: { ...wire, chatId: 'chat-1' } } as never,
          () => runtime as never,
        ),
      ).resolves.toBe('chat-1:main-turn');
      expect(runtime.query).not.toHaveBeenCalled();
    });
  });

  it('admits a read-only main feature to the queue snapshot by its exact id only (Ruling 19:57 Q5)', async () => {
    // What a daemon that ignored runningTurnsOnly would answer a session
    // holding core.chat.write: queued rows with host paths.
    const fullAnswer = {
      snapshots: [
        {
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          queue: [
            {
              id: 'q-1',
              text: 'queued',
              enqueuedAtMs: 1,
              attachmentPaths: ['/host/only/secret.png'],
              attachmentPromptContexts: ['/host/only/context'],
            },
          ],
        },
      ],
      runningTurns: [{ chatId: 'chat-1', userMessageId: 'msg-running' }],
    };
    const route = await snapshotRoute(() => Promise.resolve(fullAnswer));
    // The turn reader asks for running turns only, whatever its caller sent,
    // and main keeps nothing else of the answer.
    const answered = await route.handler({ scope: wire }, turnReader);
    expect(answered).toEqual({
      snapshots: [],
      runningTurns: [{ chatId: 'chat-1', userMessageId: 'msg-running' }],
    });
    expect(JSON.stringify(answered)).not.toContain('/host/only/');
    expect(route.query).toHaveBeenCalledWith(
      'core.chat.queue.snapshot.get',
      { scope: wire, runningTurnsOnly: true },
      expect.anything(),
    );
    expect(route.opened).toEqual([
      ['electron-main:chat-reads', ['core.chat.read']],
    ]);
    route.query.mockImplementation(() => Promise.resolve({ snapshots: [] }));
    route.opened.length = 0;
    route.query.mockClear();

    const nearMisses: [string, unknown][] = [
      [
        'another main feature',
        { ...turnReader, clientInstanceId: 'desktop-main:advisor' },
      ],
      [
        'a longer id',
        { ...turnReader, clientInstanceId: 'desktop-main:agent-actions2' },
      ],
      [
        'a suffixed id',
        { ...turnReader, clientInstanceId: 'desktop-main:agent-actions:x' },
      ],
      [
        'a shorter id',
        { ...turnReader, clientInstanceId: 'desktop-main:agent-action' },
      ],
      ['an agent interface', { ...turnReader, interfaceKind: 'mcp' }],
      ['another principal', { ...turnReader, principalId: 'someone-else' }],
      ['another authority', { ...turnReader, authorityId: 'remote-authority' }],
      [
        'a remote device',
        remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 9 }, [
          'core.chat.read',
        ]),
      ],
    ];
    for (const [label, caller] of nearMisses) {
      const refused = await route.handler({ scope: wire }, caller).then(
        () => null,
        (error: unknown) => error,
      );
      expect([label, refused instanceof CanopyOperationError]).toEqual([
        label,
        true,
      ]);
      const { payload } = refused as CanopyOperationError;
      expect([label, payload.kind, payload.details]).toMatchObject([
        label,
        'capability_unavailable',
        { operation: 'core.chat.queue.snapshot.get' },
      ]);
    }
    expect(route.opened).toEqual([]);
    expect(route.query).not.toHaveBeenCalled();

    // This computer's windows read as before, with no turns-only narrowing.
    await expect(
      route.handler(
        { scope: wire },
        {
          ...turnReader,
          clientInstanceId: 'electron-web-contents:3',
          grants: ['core.chat.read', 'core.chat.write'],
        },
      ),
    ).resolves.toEqual({ snapshots: [] });
    expect(route.query).toHaveBeenLastCalledWith(
      'core.chat.queue.snapshot.get',
      { scope: wire },
      expect.anything(),
    );
  });

  /**
   * CAN-9910 row 35: an agent's schedule change is refused while its chat
   * runs an automation run's turn. Under the daemon route main never builds
   * its queue, so the check reads that fact from core-daemon.
   */
  async function automationTurnPolicy(options: {
    terminalAutomation?: () => boolean;
    registryComplete?: boolean;
  }): Promise<{
    policy: typeof SchedulePolicy;
    mainQueue: jest.SpyInstance;
    terminalAutomation: jest.Mock;
  }> {
    jest.doMock(
      '@canopy/desktop-shared/node/agent-host-route/selector',
      () => ({
        selectAgentHostRoute: (): string => 'daemon',
      }),
    );
    jest.doMock('../../bots/gate', () => ({
      ...jest.requireActual<object>('../../bots/gate'),
      isBotsExperimentEnabled: (): boolean => true,
    }));
    jest.doMock('../../lib/workspace-registry', () => ({
      ...jest.requireActual<object>('../../lib/workspace-registry'),
      getWorkspaceType: (projectId: string): string | null =>
        projectId === 'project-1' ? 'single-repo' : null,
      hasCompleteWorkspaceRegistryIndex: (): boolean =>
        options.registryComplete ?? true,
    }));
    const terminalAutomation = jest.fn(
      options.terminalAutomation ?? ((): boolean => false),
    );
    jest.doMock('../../integration/claude-terminal-session-service', () => ({
      getClaudeTerminalSessionService: (): {
        runningAutomationTurn: typeof terminalAutomation;
      } => ({ runningAutomationTurn: terminalAutomation }),
    }));
    const queueService = await import('../../services/chat-queue-service');
    const mainQueue = jest.spyOn(queueService, 'getChatQueueService');
    const policy = await import('../../automations/schedule-mutation-policy');
    return { policy, mainQueue, terminalAutomation };
  }

  it("answers whether the caller's chat runs an automation run's turn from core-daemon as desktop-main:agent-actions, never main's queue (CAN-9910 row 35)", async () => {
    await jest.isolateModulesAsync(async () => {
      const { policy, mainQueue, terminalAutomation } =
        await automationTurnPolicy({});
      let answer: () => Promise<unknown> = () =>
        Promise.resolve({
          snapshots: [],
          runningTurns: [
            { chatId: 'chat-2', userMessageId: 'other-turn', automation: true },
            {
              chatId: 'chat-1',
              userMessageId: 'msg-running',
              automation: true,
            },
            { chatId: 'chat-4', userMessageId: 'person-turn' },
          ],
        });
      const route = await snapshotRoute(() => answer());
      const runtime = {
        query: jest.fn(
          (name: string, params: unknown, options: { caller: unknown }) => {
            expect(name).toBe('core.chat.queue.snapshot.get');
            return route.handler(params, options.caller);
          },
        ),
        instruction: jest.fn(),
      };
      const caller = (
        chatId: string,
      ): { projectId: string; worktreeId: string; chatId: string } => ({
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId,
      });

      // The chat runs an automation run's turn: refused end to end, through
      // the desktop route's reshaper, which keeps the field.
      await expect(
        policy.isRunningAutomationTurn(
          caller('chat-1'),
          () => runtime as never,
        ),
      ).resolves.toBe(true);
      await expect(
        policy.refusesAutomationTurnScheduleMutation(
          caller('chat-1'),
          () => runtime as never,
        ),
      ).resolves.toBe(true);
      expect(runtime.query).toHaveBeenCalledWith(
        'core.chat.queue.snapshot.get',
        { scope: wire, runningTurnsOnly: true },
        { caller: turnReader },
      );
      // Each read rides the live-turn route's read-only main session: no
      // write grant and no new caller.
      expect(route.opened.length).toBeGreaterThan(0);
      for (const opened of route.opened)
        expect(opened).toEqual([
          'electron-main:chat-reads',
          ['core.chat.read'],
        ]);
      // A person's turn, or no queue turn at all: the managed terminal's
      // answer, as in process.
      await expect(
        policy.isRunningAutomationTurn(
          caller('chat-4'),
          () => runtime as never,
        ),
      ).resolves.toBe(false);
      await expect(
        policy.isRunningAutomationTurn(
          caller('chat-3'),
          () => runtime as never,
        ),
      ).resolves.toBe(false);
      terminalAutomation.mockReturnValue(true);
      await expect(
        policy.isRunningAutomationTurn(
          caller('chat-3'),
          () => runtime as never,
        ),
      ).resolves.toBe(true);
      terminalAutomation.mockReturnValue(false);

      // A failed read rejects typed: never a silent "not an automation".
      answer = (): Promise<unknown> =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'down',
            retry: { kind: 'same_request', delayMs: 1_000 },
          }),
        );
      await expect(
        policy.isRunningAutomationTurn(
          caller('chat-1'),
          () => runtime as never,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        policy.refusesAutomationTurnScheduleMutation(
          caller('chat-1'),
          () => runtime as never,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(mainQueue).not.toHaveBeenCalled();
    });
  });

  it('answers a chat scope core-daemon does not serve without a call, as no queue turn can run there under the daemon route, and still asks the managed terminal (CAN-9910 row 35, OQ5)', async () => {
    await jest.isolateModulesAsync(async () => {
      const { policy, terminalAutomation } = await automationTurnPolicy({});
      // Main never builds its queue under the daemon route, for any scope.
      const queueService = await import('../../services/chat-queue-service');
      expect(queueService.isMainChatQueueAdmitted()).toBe(false);
      expect(() => queueService.getChatQueueService()).toThrow(
        'Storage write to chat_storage_v2 by electron_main refused: daemon_owned',
      );
      const runtime = { query: jest.fn(), instruction: jest.fn() };
      // Decided and refused by the daemon (its suite pins the refusal).
      for (const caller of [
        {
          projectId: PIPELINE_EDITOR_PROJECT_ID,
          worktreeId: 'worktree-1',
          chatId: 'c',
        },
        {
          projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
          worktreeId: 'worktree-1',
          chatId: 'c',
        },
        {
          projectId: CODE_REVIEW_CHAT_PROJECT_ID,
          worktreeId: 'worktree-1',
          chatId: 'c',
        },
        {
          projectId: STANDALONE_CHAT_PROJECT_ID,
          worktreeId: 'unmapped-standalone',
          chatId: 'c',
        },
      ]) {
        terminalAutomation.mockReturnValue(false);
        await expect(
          policy.isRunningAutomationTurn(caller, () => runtime as never),
        ).resolves.toBe(false);
        terminalAutomation.mockReturnValue(true);
        await expect(
          policy.isRunningAutomationTurn(caller, () => runtime as never),
        ).resolves.toBe(true);
      }
      expect(runtime.query).not.toHaveBeenCalled();
    });
  });

  it('asks core-daemon for a workspace or legacy standalone-chat scope main has not typed yet, and a refusal rejects typed rather than answering "not an automation" (CAN-9910 row 35, OQ5)', async () => {
    await jest.isolateModulesAsync(async () => {
      // Main's first complete sidebar read has not happened yet.
      const { policy, terminalAutomation } = await automationTurnPolicy({
        registryComplete: false,
      });
      const refusal = new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'unserved',
        retry: { kind: 'never' },
      });
      let answer: () => Promise<unknown> = () => Promise.reject(refusal);
      const route = await snapshotRoute(() => answer());
      const runtime = {
        query: jest.fn(
          (name: string, params: unknown, options: { caller: unknown }) => {
            expect(name).toBe('core.chat.queue.snapshot.get');
            return route.handler(params, options.caller);
          },
        ),
        instruction: jest.fn(),
      };
      await expect(
        policy.isRunningAutomationTurn(
          { projectId: 'not-typed-yet', worktreeId: 'worktree-1', chatId: 'c' },
          () => runtime as never,
        ),
      ).rejects.toBe(refusal);
      expect(runtime.query).toHaveBeenCalledTimes(1);

      // A legacy standalone-chat scope whose cowork workspace has no id-map
      // row is also undecided until main's registry completes: ask core-daemon
      // (the route translates it to the cowork home scope) so a running
      // automation turn still refuses schedule changes and a refusal fails
      // closed.
      const standalone = {
        projectId: STANDALONE_CHAT_PROJECT_ID,
        worktreeId: 'cowork-not-typed-yet',
        chatId: 'c',
      };
      await expect(
        policy.isRunningAutomationTurn(standalone, () => runtime as never),
      ).rejects.toBe(refusal);
      expect(route.query).toHaveBeenLastCalledWith(
        'core.chat.queue.snapshot.get',
        {
          scope: { workspaceId: 'cowork-not-typed-yet', worktreeId: 'home' },
          runningTurnsOnly: true,
        },
        expect.anything(),
      );
      answer = (): Promise<unknown> =>
        Promise.resolve({
          snapshots: [],
          runningTurns: [
            { chatId: 'c', userMessageId: 'msg-auto', automation: true },
          ],
        });
      await expect(
        policy.refusesAutomationTurnScheduleMutation(
          standalone,
          () => runtime as never,
        ),
      ).resolves.toBe(true);
      expect(runtime.query).toHaveBeenCalledTimes(3);

      // Standalone scopes already decided as unserved (a workflow scope, or a
      // workspace already typed as non-cowork) still answer without calling
      // the daemon.
      for (const decidedUnserved of [
        {
          projectId: STANDALONE_CHAT_PROJECT_ID,
          worktreeId: 'wf-00000000-0000-4000-8000-000000000001',
          chatId: 'c',
        },
        {
          projectId: STANDALONE_CHAT_PROJECT_ID,
          worktreeId: 'project-1',
          chatId: 'c',
        },
      ]) {
        terminalAutomation.mockReturnValue(false);
        await expect(
          policy.isRunningAutomationTurn(
            decidedUnserved,
            () => runtime as never,
          ),
        ).resolves.toBe(false);
      }
      expect(runtime.query).toHaveBeenCalledTimes(3);
    });
  });

  it("in process, answers from main's own queue and never the dispatcher (CAN-9910 row 35)", async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock(
        '@canopy/desktop-shared/node/agent-host-route/selector',
        () => ({
          selectAgentHostRoute: (): string => 'in_process',
        }),
      );
      jest.doMock('../../integration/claude-terminal-session-service', () => ({
        getClaudeTerminalSessionService: (): {
          runningAutomationTurn: () => boolean;
        } => ({ runningAutomationTurn: (): boolean => false }),
      }));
      const queueService = await import('../../services/chat-queue-service');
      const mainAutomation = jest.fn(() => true);
      jest.spyOn(queueService, 'getChatQueueService').mockReturnValue({
        runningAutomationTurn: mainAutomation,
      } as never);
      const policy = await import('../../automations/schedule-mutation-policy');
      const runtime = { query: jest.fn(), instruction: jest.fn() };
      const caller = { ...wire, projectId: 'project-1', chatId: 'chat-1' };
      await expect(
        policy.isRunningAutomationTurn(caller, () => runtime as never),
      ).resolves.toBe(true);
      expect(mainAutomation).toHaveBeenCalledWith(caller);
      expect(runtime.query).not.toHaveBeenCalled();
    });
  });

  it("keeps one automation-run predicate: main's is core-runtime's, which the daemon queue uses (CAN-9910 row 35)", async () => {
    const main = await import('../../agent-messaging/automation-run-source');
    // Red until core-runtime exports the predicate.
    const core =
      (await import('@canopy/core-runtime/node/chat/queue/chat-queue-service')) as unknown as {
        isAutomationRunInput: (request: unknown) => boolean;
      };
    expect(main.isAutomationRunInput).toBe(core.isAutomationRunInput);
    expect(
      core.isAutomationRunInput({
        userMessageId: 'm-1',
        agentSenderProvenance: {
          acceptedInputId: 'm-1',
          sender: { kind: 'pipeline', automationId: 'a-1' },
        },
      }),
    ).toBe(true);
    expect(
      core.isAutomationRunInput({
        userMessageId: 'm-1',
        nativeAutomationRunInputId: 'm-1',
      }),
    ).toBe(true);
    expect(core.isAutomationRunInput({ userMessageId: 'm-1' })).toBe(false);
  });
});

describe('launchAdmittedTurn: Electron main launches a daemon-admitted send by its receipt, with no in-process fallback (CAN-9909 8-C S31b)', () => {
  const intent = {
    cwdRootId: 'root-a',
    model: {
      selectedModelId: null,
      thinkingLevel: null,
      speed: null,
      contextWindow: null,
    },
    approval: { mode: 'ask' as const, policyRevision: 0 },
  };
  const sent = {
    commandId: 'cmd-1',
    revision: 3,
    outcome: 'applied' as const,
    messageId: 'm-1',
    launchReceipt: { attemptRef: 'attempt-1', admissionGeneration: 1 },
  };
  const input = {
    send: sent,
    scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
    chatId: 'chat-1',
    messageId: 'm-1',
    launchRequestId: 'press-1',
    intent,
  };

  /**
   * Loads the launch route in an isolated registry: earlier tests in this file
   * leave selector factories behind, and a module cached in the shared
   * registry would leak into later isolated tests' own mocks.
   */
  async function loadLaunchRoute(): Promise<typeof LaunchRoute> {
    let loaded: typeof LaunchRoute | undefined;
    await jest.isolateModulesAsync(async () => {
      loaded = await import('../daemon-chat-turn-launch-route');
    });
    if (!loaded) throw new Error('launch route not loaded');
    return loaded;
  }

  it('the compiled selection stays in_process until D5a activation (Ruling 08:22 OQ7)', () => {
    let route: string | undefined;
    jest.isolateModules(() => {
      route = jest
        .requireActual<
          typeof AgentHostRouteSelector
        >('@canopy/desktop-shared/node/agent-host-route/selector')
        .selectAgentHostRoute();
    });
    expect(route).toBe('in_process');
  });

  it('sends the receipt and intent keyed by launchRequestId on the daemon route only', async () => {
    const { launchAdmittedTurn } = await loadLaunchRoute();
    const launch = jest.fn(
      (
        _params: unknown,
        attempt: { markReached(): void; markDispatched(): void },
      ) => {
        attempt.markDispatched();
        return Promise.resolve({
          disposition: 'rejected',
          reason: 'harness_unavailable',
          attemptRef: 'attempt-1',
          admissionGeneration: 1,
          turnRunId: 'run-1',
          durableRevision: 4,
        } as never);
      },
    );
    await expect(
      launchAdmittedTurn(input, { writes: { launch }, route: () => 'daemon' }),
    ).resolves.toMatchObject({ disposition: 'rejected' });
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        receipt: sent.launchReceipt,
        launchRequestId: 'press-1',
        intent,
        revision: 1,
        _meta: { idempotencyKey: 'press-1' },
      }),
      expect.anything(),
      undefined,
      { idempotencyKey: 'press-1' },
    );
  });

  it('refuses typed under in_process or without a launch receipt, before any daemon call', async () => {
    const { launchAdmittedTurn } = await loadLaunchRoute();
    const launch = jest.fn();
    for (const [options, send] of [
      [{ route: () => 'in_process' as const }, sent],
      [
        { route: () => 'daemon' as const },
        { ...sent, launchReceipt: undefined },
      ],
      [
        { route: () => 'daemon' as const },
        { ...sent, outcome: 'conflict' as const },
      ],
    ] as const)
      await expect(
        launchAdmittedTurn(
          { ...input, send: send as never },
          { ...options, writes: { launch } },
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.chat.turn.launch.refused' },
      });
    expect(launch).not.toHaveBeenCalled();
  });
});

describe('the standalone chat summary reads its queue from core-daemon (CAN-9199 CQ-2c-S)', () => {
  const coworkId = 'cowork-1';
  const entryId = 'entry-1';
  const wire = { workspaceId: coworkId, worktreeId: entryId };
  const hostPath = '/host/only/secret.png';
  const queued = {
    projectId: coworkId,
    worktreeId: entryId,
    chatId: 'chat-queued',
    queue: [
      {
        id: 'q-1',
        text: 'Next',
        origin: 'user',
        enqueuedAtMs: 1,
        attachmentPaths: [hostPath],
      },
    ],
    waitingDelegationIds: ['delegation-1'],
  };
  const chat = (id: string): Record<string, unknown> => ({
    id,
    title: id,
    createdAt: '2026-12-01T00:00:00.000Z',
    lastMessageAt: '2026-12-02T00:00:00.000Z',
    model: 'claude-opus-4-1',
  });

  /** The client side's modules, loaded in the service's own isolation. */
  interface ClientModules {
    createCanopyClient: typeof createCanopyClient;
    createCanopyFramedConnection: typeof createCanopyFramedConnection;
  }

  /**
   * A daemon over the real transport whose queue answers the cowork Work
   * Entry: a full read names the queued row (with a host path only a
   * writer may see), a turns-only read names the running chat. `answer`
   * replaces both answers.
   */
  async function daemon(
    answer?: (params: {
      runningTurnsOnly?: true;
    }) =>
      | CoreChatQueueSnapshotGetResult
      | Promise<CoreChatQueueSnapshotGetResult>,
  ): Promise<{
    reads: { params: unknown; grants: readonly string[] }[];
    opened: [string, readonly string[]][];
    connections: { get: jest.Mock };
    useClient: (modules: ClientModules) => void;
    close: () => Promise<void>;
  }> {
    const { CORE_QUERY_DEFINITIONS } =
      await import('@canopy/protocol/canopy-core');
    const reads: { params: unknown; grants: readonly string[] }[] = [];
    const runtime = createRuntimeProfileGraph({
      profile: 'core',
      identity: { runtimeId: 'cq2cs', hostId: 'local', authorityId: 'cq2cs' },
      modules: [
        defineRuntimeModule({
          name: 'core.chat.cq2cs-queue-test',
          plane: 'core',
          definitions: {
            queries: {
              'core.chat.queue.snapshot.get':
                CORE_QUERY_DEFINITIONS['core.chat.queue.snapshot.get'],
            },
            instructions: {},
            streams: {},
          },
          handlers: {
            queries: {
              'core.chat.queue.snapshot.get': (
                params: { runningTurnsOnly?: true },
                context: CanopyHandlerContext,
              ) => {
                reads.push({ params, grants: context.caller.grants });
                if (answer) return Promise.resolve(answer(params));
                if (params.runningTurnsOnly)
                  return Promise.resolve({
                    snapshots: [],
                    runningTurns: [
                      { chatId: 'chat-running', userMessageId: 'msg-1' },
                    ],
                  });
                const writer =
                  context.caller.grants.includes('core.chat.write');
                return Promise.resolve({
                  snapshots: [
                    {
                      ...queued,
                      queue: queued.queue.map(({ attachmentPaths, ...row }) =>
                        writer
                          ? { ...row, attachmentPaths }
                          : { ...row, hasAttachments: true as const },
                      ),
                    },
                  ],
                });
              },
            },
            instructions: {},
            streams: {},
          },
        }),
      ],
      principalFor: () => 'interface',
      phaseDeadlineMs: 5_000,
    });
    await runtime.start();
    const auth = { secret: 'cq2cs', dataRootHash: '0'.repeat(64) };
    const served: { close(): Promise<void> }[] = [];
    const opened: [string, readonly string[]][] = [];
    // One @canopy/core-client instance on both sides of the route: the one
    // the isolated service under test loads (a daemon refusal is then the
    // CanopyClientError class the route converts).
    let modules: ClientModules | undefined;
    const connections = {
      get: jest.fn(
        async (caller: {
          clientInstanceId: string;
          grants: readonly string[];
        }) => {
          opened.push([caller.clientInstanceId, caller.grants]);
          const [clientWire, serverWire] = duplexPair();
          const closed = new AbortController();
          serverWire.once('close', () => closed.abort());
          const chunks = serverWire[Symbol.asyncIterator]();
          served.push(
            serveCanopyControlStream({
              stream: {
                signal: closed.signal,
                read: async (): Promise<Uint8Array | null> => {
                  const next = await chunks.next();
                  if (next.done) return null;
                  const value: unknown = next.value;
                  if (!(value instanceof Uint8Array)) throw new Error('bytes');
                  return value;
                },
                write: (bytes) =>
                  new Promise<void>((resolve, reject) =>
                    serverWire.write(bytes, (error) =>
                      error ? reject(error) : resolve(),
                    ),
                  ),
                close: (): Promise<void> => {
                  serverWire.destroy();
                  return Promise.resolve();
                },
              },
              auth,
              dispatcher: runtime.dispatcher,
              operations: runtime.operations,
              caller: {
                principalId: 'local-desktop-user',
                clientInstanceId: caller.clientInstanceId,
                authorityId: 'cq2cs',
                interfaceKind: 'desktop',
                // The daemon grants the launching desktop's proven peer
                // core.chat.write whatever it asked for (daemon.ts S20), so
                // the full read may carry host paths to main.
                grants: ['core.chat.read', 'core.chat.write'] as never,
              },
              obligations: { hold: () => (): void => undefined },
              buildVersion: 'test',
            }),
          );
          if (!modules) throw new Error('client modules not loaded');
          const client = await modules.createCanopyClient({
            connection: await modules.createCanopyFramedConnection(clientWire, {
              role: 'client',
              auth,
            }),
            clientName: 'cq2cs',
            clientVersion: '1',
            definitions: {
              queries: {
                'core.chat.queue.snapshot.get':
                  CORE_QUERY_DEFINITIONS['core.chat.queue.snapshot.get'],
              },
              instructions: {},
              streams: {},
            },
          });
          return { client };
        },
      ),
    };
    return {
      reads,
      opened,
      connections,
      useClient: (loaded) => {
        modules = loaded;
      },
      close: async (): Promise<void> => {
        await Promise.all(served.map((session) => session.close()));
        await runtime.shutdown('test');
      },
    };
  }

  /**
   * The production sender, `listStandaloneChats` (desktopSessionSnapshot),
   * over one cowork workspace with one Work Entry of three chats, the
   * route and host platform forced; main's queue throws as CQ-1 makes it.
   */
  async function withStandaloneService(
    route: 'daemon' | 'in_process',
    platform: 'darwin' | 'linux' | 'win32',
    host: {
      connections: { get: jest.Mock };
      useClient?: (modules: ClientModules) => void;
      /** Main's daemon host context; a rejection is a session setup failure. */
      filesContext?: () => Promise<{ authorityId: string }>;
    },
    run: (
      service: typeof StandaloneChatService,
      mainQueue: jest.Mock,
      isolated: {
        CanopyOperationError: typeof CanopyOperationError;
      },
    ) => Promise<void>,
  ): Promise<void> {
    await jest.isolateModulesAsync(async () => {
      jest.doMock(
        '@canopy/desktop-shared/node/agent-host-route/selector',
        () => ({ selectAgentHostRoute: (): string => route }),
      );
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<object>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): string => platform,
      }));
      jest.doMock('../electron-daemon-access', () => ({
        ...jest.requireActual<object>('../electron-daemon-access'),
        getElectronDaemonFilesContext:
          host.filesContext ??
          ((): Promise<{ authorityId: string }> =>
            Promise.resolve({ authorityId: 'cq2cs' })),
        getElectronDaemonConnections: (): typeof host.connections =>
          host.connections,
      }));
      jest.doMock('../../lib/cowork-workspace-crud', () => ({
        ...jest.requireActual<object>('../../lib/cowork-workspace-crud'),
        listCoworkWorkspacesAsChatProjects: (): Promise<unknown[]> =>
          Promise.resolve([{ id: coworkId, name: 'Cowork' }]),
      }));
      jest.doMock('../../lib/cowork-work-entries', () => ({
        ...jest.requireActual<object>('../../lib/cowork-work-entries'),
        listWorkEntryChatSummaries: (): Promise<unknown[]> =>
          Promise.resolve([
            {
              entryId,
              title: 'Entry',
              createdAt: '2026-12-01T00:00:00.000Z',
              order: 0,
              chats: [
                chat('chat-queued'),
                chat('chat-running'),
                chat('chat-idle'),
              ],
            },
            // An entry with no chat reads nothing.
            {
              entryId: 'entry-empty',
              title: 'Empty',
              createdAt: '2026-12-01T00:00:00.000Z',
              order: 1,
              chats: [],
            },
          ]),
      }));
      // Whole: the real module's import graph is cyclic under isolation.
      jest.doMock('../../automations/service', () => ({
        scheduledMessageChatKey: jest.fn(),
        getAutomationsService: (): {
          getScheduledMessagesIndex: () => Promise<undefined>;
        } => ({
          getScheduledMessagesIndex: () => Promise.resolve(undefined),
        }),
      }));
      jest.doMock('../../services/chat-state-service', () => ({
        ...jest.requireActual<object>('../../services/chat-state-service'),
        getChatStateService: (): { getTurnState: () => undefined } => ({
          getTurnState: () => undefined,
        }),
      }));
      jest.doMock('../../auth/provider-auth-state', () => ({
        ...jest.requireActual<object>('../../auth/provider-auth-state'),
        peekRemoteControlProviderAvailability: (): object => ({}),
      }));
      const mainQueue = jest.fn((): object => ({
        isTurnActive: ({ chatId }: { chatId: string }): boolean =>
          chatId === 'chat-running',
        getWorktreeSnapshots: (): unknown[] => [queued],
      }));
      if (route === 'daemon')
        mainQueue.mockImplementation((): never => {
          throw new Error('daemon_owned: main chat queue built');
        });
      jest.doMock('../../services/chat-queue-service', () => ({
        ...jest.requireActual<object>('../../services/chat-queue-service'),
        getChatQueueService: mainQueue,
      }));
      host.useClient?.({
        createCanopyClient: (await import('@canopy/core-client'))
          .createCanopyClient,
        createCanopyFramedConnection: (await import('@canopy/core-transport'))
          .createCanopyFramedConnection,
      });
      await run(
        await import('../../services/standalone-chat-service'),
        mainQueue,
        {
          CanopyOperationError: (
            await import('@canopy/core-runtime/runtime/errors')
          ).CanopyOperationError,
        },
      );
    });
  }

  const facts = (
    summaries: Record<string, unknown>[],
  ): Record<string, unknown>[] =>
    summaries.map(
      ({
        chatId,
        hasActiveChat,
        modelHarnessLocked,
        waitingDelegationIds,
      }) => ({
        chatId,
        hasActiveChat,
        modelHarnessLocked,
        ...(waitingDelegationIds === undefined ? {} : { waitingDelegationIds }),
      }),
    );
  const expected = [
    {
      chatId: 'chat-queued',
      hasActiveChat: false,
      modelHarnessLocked: true,
      waitingDelegationIds: ['delegation-1'],
    },
    { chatId: 'chat-running', hasActiveChat: true, modelHarnessLocked: false },
    { chatId: 'chat-idle', hasActiveChat: false, modelHarnessLocked: false },
  ];
  // Under the daemon route main runs no session, so the daemon's running
  // chat also locks its model and harness, as a live main session does.
  const expectedDaemon = expected.map((summary) =>
    summary.chatId === 'chat-running'
      ? { ...summary, modelHarnessLocked: true }
      : summary,
  );

  it.each(['darwin', 'linux', 'win32'] as const)(
    "builds a cowork Work Entry's summary from core-daemon's queue on %s, on main's read-only live-turns session, and never builds main's queue",
    async (platform) => {
      const host = await daemon();
      try {
        await withStandaloneService(
          'daemon',
          platform,
          host,
          async (service, mainQueue) => {
            const peerGrants = ['core.chat.read', 'core.chat.write'];
            for (const strict of [false, true]) {
              host.reads.length = 0;
              host.opened.length = 0;
              const summaries = (await service.listStandaloneChats({
                strict,
              })) as unknown as Record<string, unknown>[];
              expect(facts(summaries)).toEqual(expectedDaemon);
              expect(JSON.stringify(summaries)).not.toContain('/host/only/');
              // Two reads per Work Entry with a chat, rows then turns, on
              // the existing read-only pair (no new caller id, socket delta 0).
              expect(host.reads).toEqual([
                { params: { scope: wire }, grants: peerGrants },
                {
                  params: { scope: wire, runningTurnsOnly: true },
                  grants: peerGrants,
                },
              ]);
              for (const pair of host.opened)
                expect(pair).toEqual([
                  'electron-main:chat-reads',
                  ['core.chat.read'],
                ]);
            }
            // The daemon sent the host path to the proven peer; main keeps
            // only the reader's projection of the row.
            const read = await service.readStandaloneDaemonQueue({
              projectId: coworkId,
              worktreeId: entryId,
            });
            expect(JSON.stringify(read?.snapshots)).not.toContain(
              '/host/only/',
            );
            expect(read?.snapshots[0]?.queue).toEqual([
              {
                id: 'q-1',
                text: 'Next',
                origin: 'user',
                enqueuedAtMs: 1,
                hasAttachments: true,
              },
            ]);
            expect([...(read?.runningChatIds ?? [])]).toEqual(['chat-running']);
            expect(mainQueue).not.toHaveBeenCalled();
          },
        );
      } finally {
        await host.close();
      }
    },
  );

  it('keeps a chat active and locked when its last queued row starts a turn while the rows are read (no sample misses it)', async () => {
    // The daemon dispatches chat-queued's only row while the full read is
    // still sampling storage: the row leaves the queue, then its turn runs.
    let dispatched = false;
    let rowsPending = false;
    let turnsReadDuringRows = false;
    const host = await daemon(async (params) => {
      if (params.runningTurnsOnly) {
        if (rowsPending) turnsReadDuringRows = true;
        return {
          snapshots: [],
          runningTurns: [
            ...(dispatched
              ? [{ chatId: 'chat-queued', userMessageId: 'q-1' }]
              : []),
            { chatId: 'chat-running', userMessageId: 'msg-1' },
          ],
        };
      }
      rowsPending = true;
      await new Promise((resolve) => setTimeout(resolve, 25));
      dispatched = true;
      rowsPending = false;
      return { snapshots: [] };
    });
    try {
      await withStandaloneService(
        'daemon',
        'win32',
        host,
        async (service, mainQueue) => {
          const summaries = (await service.listStandaloneChats({
            strict: true,
          })) as unknown as Record<string, unknown>[];
          expect(turnsReadDuringRows).toBe(false);
          expect(facts(summaries)).toEqual([
            {
              chatId: 'chat-queued',
              hasActiveChat: true,
              modelHarnessLocked: true,
            },
            {
              chatId: 'chat-running',
              hasActiveChat: true,
              modelHarnessLocked: true,
            },
            {
              chatId: 'chat-idle',
              hasActiveChat: false,
              modelHarnessLocked: false,
            },
          ]);
          expect(mainQueue).not.toHaveBeenCalled();
        },
      );
    } finally {
      await host.close();
    }
  });

  it('fails the snapshot typed when core-daemon cannot read the queue, strict or not, and never publishes an empty queue', async () => {
    const host = await daemon(() => {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.chat.queue.snapshot.unavailable',
        message: 'The daemon chat queue host is not ready.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
    });
    try {
      await withStandaloneService(
        'daemon',
        'win32',
        host,
        async (service, mainQueue, isolated) => {
          for (const strict of [false, true]) {
            const refused = await service.listStandaloneChats({ strict }).then(
              () => null,
              (error: unknown) => error,
            );
            // The class the isolated route throws, not this file's copy.
            expect(refused).toBeInstanceOf(isolated.CanopyOperationError);
            expect((refused as CanopyOperationError).payload).toMatchObject({
              kind: 'unavailable',
              code: 'core.chat.queue.snapshot.unavailable',
            });
          }
          expect(mainQueue).not.toHaveBeenCalled();
        },
      );
    } finally {
      await host.close();
    }
  });

  it.each([
    [
      'the data folder cannot be prepared',
      Object.assign(new Error('EACCES: permission denied, mkdir /host/only'), {
        code: 'EACCES',
      }),
      'files',
    ],
    [
      "this Windows account's identity cannot be read",
      Object.assign(
        new Error('Local account SID unavailable for C:\\Users\\host-only'),
        { name: 'LocalAuthorityIdentityError' },
      ),
      'files',
    ],
    [
      'the connection service rejects untyped',
      new Error('spawn /host/only/canopy-daemon ENOENT'),
      'connect',
    ],
    // Every row names all three columns: a shorter row would make jest-each
    // pass `done` as the third argument and wait for it.
  ] as [string, Error, 'files' | 'connect'][])(
    'fails the snapshot typed unavailable when the daemon session cannot be opened because %s, strict or not',
    async (_label, failure, where) => {
      const connections = {
        get: jest.fn((): Promise<never> => Promise.reject(failure)),
      };
      await withStandaloneService(
        'daemon',
        'win32',
        {
          connections,
          ...(where === 'connect'
            ? {}
            : { filesContext: (): Promise<never> => Promise.reject(failure) }),
        },
        async (service, mainQueue, isolated) => {
          for (const strict of [false, true]) {
            const refused = await service.listStandaloneChats({ strict }).then(
              () => null,
              (error: unknown) => error,
            );
            expect(refused).toBeInstanceOf(isolated.CanopyOperationError);
            const { payload } = refused as CanopyOperationError;
            expect(payload).toMatchObject({
              kind: 'unavailable',
              details: { reason: 'host_unavailable' },
              // A host failure a new attempt would only repeat.
              retry: { kind: 'never' },
            });
            // A safe message: no host path or account name.
            expect(JSON.stringify(payload)).not.toMatch(/host-only|\/host\//);
          }
          expect(connections.get).toHaveBeenCalledTimes(
            where === 'connect' ? 2 : 0,
          );
          expect(mainQueue).not.toHaveBeenCalled();
        },
      );
    },
  );

  it('keeps a tagged reason a new attempt can clear, and retries it, when the daemon session is lost while opening', async () => {
    const connections = { get: jest.fn() };
    await withStandaloneService(
      'daemon',
      'linux',
      { connections },
      async (service, mainQueue, isolated) => {
        // The isolated route's own tag, as the connection service sets it.
        const { markUnreachable } =
          await import('../electron-daemon-connection');
        connections.get.mockImplementation(() =>
          Promise.reject(
            markUnreachable(
              new Error('socket /host/only/daemon.sock closed'),
              'connection_lost',
            ),
          ),
        );
        for (const strict of [false, true]) {
          const refused = await service.listStandaloneChats({ strict }).then(
            () => null,
            (error: unknown) => error,
          );
          expect(refused).toBeInstanceOf(isolated.CanopyOperationError);
          const { payload } = refused as CanopyOperationError;
          expect(payload).toMatchObject({
            kind: 'unavailable',
            details: { reason: 'connection_lost' },
            retry: { kind: 'same_request' },
          });
          expect(JSON.stringify(payload)).not.toContain('/host/only/');
        }
        expect(mainQueue).not.toHaveBeenCalled();
      },
    );
  });

  it("in process, reads main's own queue as before and opens no daemon session", async () => {
    const connections = { get: jest.fn() };
    await withStandaloneService(
      'in_process',
      'win32',
      { connections },
      async (service, mainQueue) => {
        const summaries =
          (await service.listStandaloneChats()) as unknown as Record<
            string,
            unknown
          >[];
        expect(facts(summaries)).toEqual(expected);
        expect(mainQueue).toHaveBeenCalled();
        expect(connections.get).not.toHaveBeenCalled();
      },
    );
  });

  // A Remote Control controller shows a Cowork chat's queued rows from this
  // listing alone (CAN-9939), so every row carries its queue on both routes,
  // with attachments only flagged; the ledger rows a compact row cannot read
  // stay out.
  it.each(['daemon', 'in_process'] as const)(
    "carries each chat's queued rows on the %s route, without host paths",
    async (route) => {
      const host = await daemon();
      try {
        await withStandaloneService(route, 'darwin', host, async (service) => {
          const summaries = (await service.listStandaloneChats({
            strict: true,
          })) as unknown as Record<string, unknown>[];
          expect(
            summaries.map(({ chatId, queuedMessages }) => ({
              chatId,
              queuedMessages,
            })),
          ).toEqual([
            {
              chatId: 'chat-queued',
              queuedMessages: [
                expect.objectContaining({
                  id: 'q-1',
                  text: 'Next',
                  origin: 'user',
                  enqueuedAtMs: 1,
                  hasAttachments: true,
                }),
              ],
            },
            { chatId: 'chat-running', queuedMessages: [] },
            { chatId: 'chat-idle', queuedMessages: [] },
          ]);
          expect(JSON.stringify(summaries)).not.toContain('/host/only/');
          for (const summary of summaries)
            expect(summary).not.toHaveProperty('inputDelivery');
        });
      } finally {
        await host.close();
      }
    },
  );

  it('refuses the queue rows to a read-only standalone summary id and to a remote device, before any daemon call (Ruling 08:20 Q2)', async () => {
    const live = await import('../daemon-chat-live-turns-route');
    const query = jest.fn(() => Promise.resolve({ snapshots: [] }));
    const opened: string[] = [];
    const handler = live.routeChatQueueSnapshotQuery({
      route: (): 'daemon' => 'daemon',
      platform: (): 'win32' => 'win32',
      openSession: (clientInstanceId: string) => {
        opened.push(clientInstanceId);
        return Promise.resolve({ query, instruction: jest.fn() } as never);
      },
    });
    const nearMisses: [string, unknown][] = [
      [
        'a read-only desktop-main:standalone-chat-summary reader asking for full rows',
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'desktop-main:standalone-chat-summary',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.chat.read'],
        },
      ],
      [
        'a remote paired device',
        remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 3 }, [
          'core.chat.read',
          'core.chat.write',
        ]),
      ],
    ];
    for (const [label, caller] of nearMisses) {
      let refused: unknown = null;
      try {
        await handler({ scope: wire }, {
          caller,
          metadata: {},
          signal: new AbortController().signal,
        } as never);
      } catch (error) {
        refused = error;
      }
      expect([label, refused instanceof CanopyOperationError]).toEqual([
        label,
        true,
      ]);
      expect([label, (refused as CanopyOperationError).payload.kind]).toEqual([
        label,
        'capability_unavailable',
      ]);
    }
    expect(opened).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('main chat send under the daemon route launches through core.chat.turn.launch (CAN-9199 CQ-2b-1a)', () => {
  const windowCaller = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop' as const,
    grants: ['core.chat.read' as const, 'core.chat.write' as const],
  };
  const scope = { workspaceId: 'project-1', worktreeId: 'worktree-1' };
  const sha256 = (input: string): string =>
    createHash('sha256').update(input).digest('hex');
  const sendId = (chatId: string, messageId: string): string =>
    chatSendCommandId(chatId, messageId, sha256);
  const turnId = (chatId: string, messageId: string): string =>
    chatTurnLaunchRequestId(chatId, messageId, sha256);
  // core-daemon's validateId charset.
  const DAEMON_ID = /^[a-z0-9][a-z0-9-]*$/;
  const receipt = { attemptRef: 'att-1', admissionGeneration: 1 };
  const binding = {
    attemptRef: 'att-1',
    admissionGeneration: 1,
    turnRunId: 'run-1',
    durableRevision: 2,
  };
  const composer = (userMessageId: string, extra: object = {}): never =>
    ({
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
      userMessageId,
      text: 'hello',
      initiationSource: 'user',
      model: 'claude-sonnet',
      thinkingLevel: 'high',
      approvalMode: 'auto',
      ...extra,
    }) as never;

  function harness(
    options: {
      caller?: unknown;
      root?: { id: string } | null;
      sent?: (params: { messageId: string }) => unknown;
      launched?: () => Promise<unknown>;
      route?: 'daemon' | 'in_process';
      platform?: 'win32' | null;
    } = {},
  ): {
    deps: never;
    send: jest.Mock;
    launch: jest.Mock;
    findWorkerRoot: jest.Mock;
  } {
    const send = jest.fn((params: { messageId: string }) =>
      Promise.resolve(
        options.sent?.(params) ?? {
          commandId: 'c',
          revision: 1,
          outcome: 'applied',
          messageId: params.messageId,
          launchReceipt: receipt,
        },
      ),
    );
    const launch = jest.fn(
      (_params: unknown, attempt: { markDispatched(): void }) => {
        attempt.markDispatched();
        return (
          options.launched?.() ??
          Promise.resolve({ disposition: 'accepted', ...binding })
        );
      },
    );
    const findWorkerRoot = jest.fn(() =>
      Promise.resolve(
        options.root === undefined ? { id: 'root-a' } : options.root,
      ),
    );
    return {
      send,
      launch,
      findWorkerRoot,
      deps: {
        caller: () => ('caller' in options ? options.caller : windowCaller),
        send,
        findWorkerRoot,
        resolveCwd: () => '/host/only/worktree',
        approvalRevision: () => 3,
        route: () => options.route ?? 'daemon',
        platform: () => ('platform' in options ? options.platform : 'win32'),
        writes: { launch },
      } as never,
    };
  }

  async function route(): Promise<
    typeof SendLaunchModule.routeChatSendToDaemon
  > {
    return (await import('../daemon-chat-send-launch')).routeChatSendToDaemon;
  }

  const launchId = (call: unknown): string | undefined =>
    (call as [{ launchRequestId: string }] | undefined)?.[0].launchRequestId;

  async function refusal(promise: Promise<unknown>): Promise<{
    kind: string;
    code?: string;
    details?: Record<string, unknown>;
  }> {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CanopyOperationError);
    return (error as CanopyOperationError).payload as never;
  }

  it("narrows a composer send's mode to the chat's committed one before it reaches the daemon (CAN-4469)", async () => {
    const send = await route();
    const intentMode = (h: { send: jest.Mock }): unknown =>
      (
        h.send.mock.calls[0] as [
          { launchIntent: { approval: { mode: string } } },
        ]
      )[0].launchIntent.approval.mode;
    const committed = jest.fn(() => Promise.resolve('ask' as const));
    const stale = harness();
    await send(composer('m-stale', { approvalMode: 'full-access' }), {
      ...(stale.deps as object),
      committedApprovalMode: committed,
    } as never);
    expect(committed).toHaveBeenCalledWith({
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
      userMessageId: 'm-stale',
    });
    expect(intentMode(stale)).toBe('ask');

    // Near miss: a stricter send keeps its own mode under a looser chat.
    const stricter = harness();
    await send(composer('m-strict', { approvalMode: 'ask' }), {
      ...(stricter.deps as object),
      committedApprovalMode: () => Promise.resolve('full-access'),
    } as never);
    expect(intentMode(stricter)).toBe('ask');
  });

  it('a composer send commits through core.chat.message.send, then launches its admitted turn, and never reaches the main chat queue or send engine', async () => {
    const send = await route();
    const h = harness();
    await expect(send(composer('m-1'), h.deps)).resolves.toEqual({
      disposition: 'dispatched',
    });
    expect(h.send).toHaveBeenCalledWith(
      {
        scope,
        commandId: sendId('chat-1', 'm-1'),
        _meta: { idempotencyKey: sendId('chat-1', 'm-1') },
        chatId: 'chat-1',
        messageId: 'm-1',
        text: 'hello',
        // CAN-9908: the frozen intent rides the send, so a queued send the
        // launch never claims still carries it.
        launchIntent: {
          cwdRootId: 'root-a',
          model: {
            selectedModelId: 'claude-sonnet',
            thinkingLevel: 'high',
            speed: null,
            contextWindow: null,
          },
          approval: { mode: 'auto', policyRevision: 3 },
          mode: { planMode: null, codexProposalMode: null },
          capabilities: { deferredToolsAllowed: null },
          harness: { providerType: null, executionHarness: null },
          resume: false,
          reseed: false,
        },
      },
      {
        caller: windowCaller,
        metadata: { idempotencyKey: sendId('chat-1', 'm-1') },
      },
    );
    expect(h.launch).toHaveBeenCalledTimes(1);
    const [params] = h.launch.mock.calls[0] as [
      { launchRequestId: string; receipt: unknown; _meta: unknown },
    ];
    expect(params).toMatchObject({
      scope,
      chatId: 'chat-1',
      messageId: 'm-1',
      receipt,
      revision: 1,
      _meta: { idempotencyKey: params.launchRequestId },
    });
    // The launch claims under the very intent the send stored.
    expect((h.launch.mock.calls[0] as [{ intent: unknown }])[0].intent).toEqual(
      (h.send.mock.calls[0] as [{ launchIntent: unknown }])[0].launchIntent,
    );

    // Near miss: a send answered without a receipt refuses typed, and
    // nothing launches or runs in process.
    const bare = harness({
      sent: (p) => ({
        commandId: 'c',
        revision: 1,
        outcome: 'applied',
        messageId: p.messageId,
        turnDispatch: 'failed',
      }),
    });
    await expect(
      refusal(send(composer('m-1b'), bare.deps)),
    ).resolves.toMatchObject({
      kind: 'failed_precondition',
      code: 'core.chat.turn.launch.refused',
    });
    expect(bare.send).toHaveBeenCalledTimes(1);
    expect(bare.launch).not.toHaveBeenCalled();
  });

  it.each([
    ['accepted', { disposition: 'accepted' }, null],
    ['accept_failed', { disposition: 'accept_failed' }, null],
    ['pending', { disposition: 'pending' }, null],
    [
      'parked',
      {
        disposition: 'parked',
        queueEntryId: 'q-1',
        blockingTurnId: 't-0',
        queueRevision: 4,
      },
      null,
    ],
    [
      'stopped',
      { disposition: 'stopped', reason: 'stopped_before_handoff' },
      'stopped_before_handoff',
    ],
    [
      'rejected',
      { disposition: 'rejected', reason: 'harness_unavailable' },
      'harness_unavailable',
    ],
    ['outcome_unknown', { disposition: 'outcome_unknown' }, 'unknown'],
  ] as const)(
    'a %s launch disposition reaches the composer as its ruled state',
    async (name, answer, reason) => {
      const send = await route();
      const h = harness({
        launched: () => Promise.resolve({ ...binding, ...answer }),
      });
      const sent = send(composer(`m-2-${name}`), h.deps);
      if (reason === null)
        await expect(sent).resolves.toEqual({ disposition: 'dispatched' });
      // Not a refusal: the same send again replays this launch.
      else if (reason === 'unknown')
        await expect(refusal(sent)).resolves.toMatchObject({
          kind: 'unavailable',
          retry: { kind: 'never' },
        });
      else
        await expect(refusal(sent)).resolves.toMatchObject({
          kind: 'failed_precondition',
          code: 'core.chat.turn.launch.refused',
          details: { reason },
        });
    },
  );

  it('a lost launch reply replays the same launchRequestId and idempotency key, never a second press', async () => {
    const send = await route();
    let lost = true;
    const h = harness({
      launched: () =>
        lost
          ? Promise.reject(new CanopyOutcomeUnknownError())
          : Promise.resolve({ disposition: 'accepted', ...binding }),
      sent: (p) => ({
        commandId: 'c',
        revision: 1,
        outcome: lost ? 'applied' : 'already_applied',
        messageId: p.messageId,
        launchReceipt: receipt,
      }),
    });
    await expect(refusal(send(composer('m-3'), h.deps))).resolves.toMatchObject(
      { kind: 'unavailable' },
    );
    lost = false;
    await expect(send(composer('m-3'), h.deps)).resolves.toEqual({
      disposition: 'already_accepted',
    });
    const ids = h.launch.mock.calls.map(
      ([params, , , metadata]) =>
        [
          (params as { launchRequestId: string }).launchRequestId,
          (metadata as { idempotencyKey: string }).idempotencyKey,
        ] as const,
    );
    expect(ids).toHaveLength(2);
    expect(ids[1]).toEqual(ids[0]);
    expect(ids[0][0]).toBe(ids[0][1]);
    expect(ids[0][0]).toBe(turnId('chat-1', 'm-3'));
    expect(ids[0][0]).toMatch(DAEMON_ID);

    // A replay after a definite answer (a restart, or the renderer's
    // already_accepted path) launches under the same id again.
    await expect(send(composer('m-3'), h.deps)).resolves.toEqual({
      disposition: 'already_accepted',
    });
    expect(launchId(h.launch.mock.calls[2])).toBe(ids[0][0]);

    // Near miss: another message is another press, under its own id.
    await send(composer('m-3b'), h.deps);
    const other = launchId(h.launch.mock.calls[3]);
    expect(other).toBeDefined();
    expect(other).not.toBe(ids[0][0]);
  });

  it('a replayed send whose settings moved since the press answers already_accepted, never a second launch', async () => {
    const send = await route();
    const refused = new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.chat.turn.launch.refused',
      message: 'changed',
      details: { reason: 'intent_changed' },
      retry: { kind: 'never' },
    });
    const replay = harness({
      launched: () => Promise.reject(refused),
      sent: (p) => ({
        commandId: 'c',
        revision: 1,
        outcome: 'already_applied',
        messageId: p.messageId,
        launchReceipt: receipt,
      }),
    });
    await expect(send(composer('m-10'), replay.deps)).resolves.toEqual({
      disposition: 'already_accepted',
    });
    // Near miss: a first send refused intent_changed stays a typed refusal.
    const first = harness({ launched: () => Promise.reject(refused) });
    await expect(
      refusal(send(composer('m-10b'), first.deps)),
    ).resolves.toMatchObject({ details: { reason: 'intent_changed' } });
    // CAN-9908: a replay whose first press never launched (the daemon keeps
    // the stored intent, not_admitted) says the turn did not start.
    const unlaunched = harness({
      launched: () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.chat.turn.launch.refused',
            message: 'not admitted',
            details: { reason: 'not_admitted' },
            retry: { kind: 'never' },
          }),
        ),
      sent: (p) => ({
        commandId: 'c',
        revision: 1,
        outcome: 'already_applied',
        messageId: p.messageId,
        launchReceipt: receipt,
      }),
    });
    await expect(
      refusal(send(composer('m-10c'), unlaunched.deps)),
    ).resolves.toMatchObject({ details: { reason: 'not_admitted' } });
  });

  it('a send a steer took answers already_accepted on the daemon evidence (its replay names the steer), and a real Stop, an evicted attempt or a gone send stays a refusal (CAN-9908)', async () => {
    const send = await route();
    // [outcome, carries a launch receipt, names the steer]
    type Answer = readonly [string, boolean, boolean];
    // Each send answers in turn: the press, then the evidence replay.
    const sends = (
      ...answers: Answer[]
    ): ((p: { messageId: string }) => unknown) => {
      let call = 0;
      return (p) => {
        const [outcome, withReceipt, steered] = answers[
          Math.min(call++, answers.length - 1)
        ] ?? ['applied', true, false];
        return {
          commandId: 'c',
          revision: 1,
          outcome,
          messageId: p.messageId,
          ...(withReceipt && { launchReceipt: receipt }),
          ...(steered && { reason: CHAT_SEND_STEERED_REASON }),
        };
      };
    };
    const refusedWith =
      (reason: string): (() => Promise<unknown>) =>
      () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.chat.turn.launch.refused',
            message: reason,
            details: { reason },
            retry: { kind: 'never' },
          }),
        );
    const stopped = (): Promise<unknown> =>
      Promise.resolve({
        disposition: 'stopped',
        reason: 'stopped_before_handoff',
        ...binding,
      });
    // Taken before the replay: it names the steer, nothing launches.
    const taken = harness({ sent: sends(['already_applied', false, true]) });
    await expect(send(composer('m-12'), taken.deps)).resolves.toEqual({
      disposition: 'already_accepted',
    });
    expect(taken.launch).not.toHaveBeenCalled();
    expect(taken.send).toHaveBeenCalledTimes(1);
    // Taken while the replay's launch ran, or before a first send's launch
    // claimed it: the launch fails or stops, and the replay names the steer.
    for (const [id, launched, first] of [
      ['m-12b', refusedWith('stopped_before_handoff'), 'already_applied'],
      ['m-12c', refusedWith('not_admitted'), 'already_applied'],
      ['m-12d', stopped, 'applied'],
    ] as const)
      await expect(
        send(
          composer(id),
          harness({
            launched,
            sent: sends([first, true, false], ['already_applied', false, true]),
          }).deps,
        ),
      ).resolves.toEqual({ disposition: 'already_accepted' });
    // Near misses stay refusals: a real Stop keeps its receipt; an evicted
    // attempt's replay, a gone send or one not saved has no receipt to
    // launch, so nothing is sent again.
    await expect(
      refusal(
        send(
          composer('m-12e'),
          harness({
            launched: stopped,
            sent: sends(['already_applied', true, false]),
          }).deps,
        ),
      ),
    ).resolves.toMatchObject({ details: { reason: 'stopped_before_handoff' } });
    for (const [id, outcome] of [
      ['m-12f', 'already_applied'],
      ['m-12g', 'not_found'],
      ['m-12h', 'rejected'],
    ] as const) {
      const h = harness({
        sent: sends([outcome, false, false], ['applied', true, false]),
      });
      await expect(send(composer(id), h.deps)).rejects.toBeInstanceOf(
        CanopyOperationError,
      );
      expect(h.send).toHaveBeenCalledTimes(1);
    }
    // A steer still in flight: the evidence replay's unknown outcome stands
    // (never the launch's stop as a refusal).
    const unconfirmed = new CanopyOperationError({
      kind: 'unavailable',
      message: 'A steer has not confirmed this message yet.',
      retry: { kind: 'never' },
    });
    const press = sends(['applied', true, false]);
    let presses = 0;
    await expect(
      send(
        composer('m-12i'),
        harness({
          launched: stopped,
          sent: (p) =>
            presses++ === 0 ? press(p) : Promise.reject(unconfirmed),
        }).deps,
      ),
    ).rejects.toBe(unconfirmed);
  });

  it('CAN-9908 L2 an ordinary composer send and its follow-up launch with every composer setting, under ids the daemon accepts', async () => {
    const send = await route();
    const h = harness();
    // What the composer sends (L0 route report, layer 2), and on a
    // follow-up the session state it echoes.
    const ordinary = {
      inputMode: 'typed',
      planMode: false,
      deferredToolsAllowed: true,
      providerType: 'codex',
      executionHarness: 'codex',
      codexProposalMode: 'optional',
      interfaceMode: 'canopy',
      pluginSelections: {},
    };
    await expect(send(composer('m-l2', ordinary), h.deps)).resolves.toEqual({
      disposition: 'dispatched',
    });
    await expect(
      send(
        composer('m-l2b', {
          ...ordinary,
          inputMode: 'voice',
          planMode: true,
          sdkSessionId: 'thread-1',
          codexReconstructionSeedId: 'seed-1',
          globalInstructionsSnapshot: 'snapshot',
          sessionApprovalRules: [],
        }),
        h.deps,
      ),
    ).resolves.toEqual({ disposition: 'dispatched' });
    const [first, second] = h.send.mock.calls as [
      { commandId: string; launchIntent: unknown },
    ][];
    expect(first?.[0].commandId).toBe(sendId('chat-1', 'm-l2'));
    expect(first?.[0].launchIntent).toMatchObject({
      mode: { planMode: false, codexProposalMode: 'optional' },
      capabilities: { deferredToolsAllowed: true },
      harness: { providerType: 'codex', executionHarness: 'codex' },
      inputMode: 'typed',
      // No session named: the daemon starts fresh (CAN-9343).
      resume: false,
      reseed: false,
    });
    expect(second?.[0].launchIntent).toMatchObject({
      mode: { planMode: true, codexProposalMode: 'optional' },
      inputMode: 'voice',
      // A session named: only the choice crosses, never the id.
      resume: true,
      reseed: true,
    });
    // A Codex seed named alone is its own choice; it never resumes the
    // stored session.
    await send(
      composer('m-l2d', { ...ordinary, codexReconstructionSeedId: 'seed-2' }),
      h.deps,
    );
    expect(
      (h.send.mock.calls[2] as [{ launchIntent: unknown }])[0].launchIntent,
    ).toMatchObject({ resume: false, reseed: true });
    // The echoed session state never crosses: the daemon resumes the
    // session its own chat store holds.
    expect(JSON.stringify(h.send.mock.calls)).not.toContain('thread-1');
    expect(JSON.stringify(h.launch.mock.calls)).not.toContain('snapshot');
    for (const call of h.send.mock.calls as [{ commandId: string }][])
      expect(call[0].commandId).toMatch(DAEMON_ID);
    for (const call of h.launch.mock.calls)
      expect(launchId(call)).toMatch(DAEMON_ID);

    // A Copilot chat's send goes through the same launch.
    await expect(
      send(
        composer('m-l2c', {
          providerType: 'copilot',
          executionHarness: 'copilot',
        }),
        h.deps,
      ),
    ).resolves.toEqual({ disposition: 'dispatched' });
    expect(
      (h.launch.mock.calls[3] as [{ intent: unknown }])[0].intent,
    ).toMatchObject({
      harness: { providerType: 'copilot', executionHarness: 'copilot' },
    });

    // Near miss: chat and message ids that join to the same text are two
    // presses under two ids.
    expect(sendId('a-b', 'c')).not.toBe(sendId('a', 'b-c'));
  });

  it('a cwd that does not resolve refuses cwd_unbound before any read or send', async () => {
    const send = await route();
    const h = harness();
    const deps = {
      ...(h.deps as object),
      resolveCwd: () => {
        throw new Error('unknown project');
      },
    } as never;
    await expect(refusal(send(composer('m-11'), deps))).resolves.toMatchObject({
      details: { reason: 'cwd_unbound' },
    });
    expect(h.findWorkerRoot).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each([
    ['attachments', { attachmentPaths: ['/host/only/a.png'] }],
    [
      'file references',
      { fileReferences: [{ displayPath: 'a', absolutePath: '/a' }] },
    ],
    ['the Claude Code terminal interface', { interfaceMode: 'claude-code' }],
    [
      'a plugin selection',
      {
        pluginSelections: {
          pluginRefs: [{ marketplaceId: 'm', pluginName: 'p' }],
        },
      },
    ],
    ['an unknown input mode', { inputMode: 'telepathy' }],
    [
      // A daemon launch carries no session rules yet; a deny rule dropped
      // under full access would let its tool run.
      'session approval rules',
      {
        sessionApprovalRules: [
          { tool: 'Bash', pattern: 'rm *', decision: 'deny' },
        ],
      },
    ],
    ['an unknown model setting', { modelConfig: { effort: 'max' } }],
    [
      'two thinking levels that disagree',
      { modelConfig: { thinkingLevel: 'low' } },
    ],
  ])(
    'a send carrying %s still refuses host_state_unwired under the daemon route',
    async (_label, extra) => {
      const send = await route();
      const h = harness();
      await expect(
        refusal(send(composer('m-4', extra), h.deps)),
      ).resolves.toMatchObject({
        kind: 'capability_unavailable',
        details: { reason: 'host_state_unwired' },
      });
      expect(h.findWorkerRoot).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['watcher facts', { watcherDeliveryId: 'w-1' }],
    ['an automation initiation', { initiationSource: 'automation' }],
  ])(
    "a composer send carrying %s, main's own facts, refuses host_send_untrusted before any read (CAN-9908)",
    async (_label, extra) => {
      const send = await route();
      const h = harness();
      await expect(
        refusal(send(composer('m-4h', extra), h.deps)),
      ).resolves.toMatchObject({
        kind: 'capability_unavailable',
        details: { reason: 'host_send_untrusted' },
      });
      expect(h.findWorkerRoot).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    },
  );

  it('the launch intent carries the scope worker-root id, never a path; no catalog root refuses before the send', async () => {
    const send = await route();
    const h = harness();
    await send(
      composer('m-5', {
        modelConfig: { speed: 'fast', contextWindow: 'maximum' },
      }),
      h.deps,
    );
    expect(h.findWorkerRoot).toHaveBeenCalledWith(scope, '/host/only/worktree');
    const [params] = h.launch.mock.calls[0] as [{ intent: unknown }];
    expect(params.intent).toEqual({
      cwdRootId: 'root-a',
      model: {
        selectedModelId: 'claude-sonnet',
        thinkingLevel: 'high',
        speed: 'fast',
        contextWindow: 'maximum',
      },
      approval: { mode: 'auto', policyRevision: 3 },
      mode: { planMode: null, codexProposalMode: null },
      capabilities: { deferredToolsAllowed: null },
      harness: { providerType: null, executionHarness: null },
      resume: false,
      reseed: false,
    });
    expect(JSON.stringify(h.launch.mock.calls)).not.toContain('/host/only/');

    // Near miss: a cwd outside the catalog sends nothing, so no minted
    // attempt is stranded.
    const none = harness({ root: null });
    await expect(
      refusal(send(composer('m-5b'), none.deps)),
    ).resolves.toMatchObject({ details: { reason: 'cwd_unbound' } });
    expect(none.send).not.toHaveBeenCalled();
    expect(none.launch).not.toHaveBeenCalled();
  });

  it('a thinking level outside the launch enum refuses typed before the send', async () => {
    const send = await route();
    const h = harness();
    await expect(
      refusal(send(composer('m-6', { thinkingLevel: 'galaxy-brain' }), h.deps)),
    ).resolves.toMatchObject({ details: { reason: 'host_state_unwired' } });
    expect(h.send).not.toHaveBeenCalled();
    // Near miss: an in-enum value routes.
    await expect(
      send(composer('m-6b', { thinkingLevel: 'low' }), h.deps),
    ).resolves.toEqual({ disposition: 'dispatched' });
  });

  it('the in_process route keeps the INTERIM send body: nothing is sent, read or launched here', async () => {
    const send = await route();
    for (const h of [
      harness({ route: 'in_process' }),
      harness({ platform: null }),
    ]) {
      await expect(send(composer('m-7'), h.deps)).resolves.toBeUndefined();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.findWorkerRoot).not.toHaveBeenCalled();
      expect(h.launch).not.toHaveBeenCalled();
    }
  });

  it('win32 selects the daemon send route', async () => {
    const { DAEMON_CHAT_MESSAGING_PLATFORMS } =
      await import('../daemon-chat-messaging-route');
    expect(DAEMON_CHAT_MESSAGING_PLATFORMS.win32).toBe(true);
    const send = await route();
    const h = harness({ platform: 'win32' });
    await expect(send(composer('m-8'), h.deps)).resolves.toEqual({
      disposition: 'dispatched',
    });
    expect(h.launch).toHaveBeenCalledTimes(1);
  });

  it('RC, paired and other-authority senders stay refused before any read, and no window means no send', async () => {
    const send = await route();
    const cases: [string, unknown, string][] = [
      [
        'a Remote Control device',
        remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 9 }, [
          'core.chat.write',
        ]),
        'remote_authorization_unbound',
      ],
      [
        'another authority',
        { ...windowCaller, authorityId: 'remote-authority' },
        'caller_unbound',
      ],
      [
        'a non-desktop interface',
        { ...windowCaller, interfaceKind: 'cli' },
        'caller_unbound',
      ],
      ['no sender', undefined, 'caller_unbound'],
    ];
    for (const [label, caller, reason] of cases) {
      const h = harness({ caller });
      const payload = await refusal(send(composer(`m-9-${label}`), h.deps));
      expect([label, payload.details?.reason]).toEqual([label, reason]);
      expect(h.findWorkerRoot).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    }
  });
  describe('Stop of a turn this computer launched on the daemon (CQ-2b-1a Stop, L3 D4-Stop attempt arm)', () => {
    const cancelAnswer = (attemptStop: string): never =>
      ({
        chatId: 'x',
        workspaceId: 'project-1',
        worktreeId: 'worktree-1',
        title: 't',
        state: 'idle',
        revision: 1,
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
        attemptStop,
      }) as never;
    const answering =
      (attemptStop: string): (() => Promise<unknown>) =>
      (): Promise<unknown> =>
        Promise.resolve(cancelAnswer(attemptStop));
    const lostReply = (): Promise<unknown> =>
      Promise.reject(new CanopyOutcomeUnknownError());
    const firstArg = (call: unknown): unknown =>
      (call as unknown[] | undefined)?.[0];
    function stopper(answers: (() => Promise<unknown>)[]): jest.Mock {
      let call = 0;
      return jest.fn(
        (_params: unknown, attempt: { markDispatched(): void }) => {
          attempt.markDispatched();
          const next = answers[Math.min(call, answers.length - 1)];
          call += 1;
          return next();
        },
      );
    }
    async function launched(chatId: string, messageId: string): Promise<void> {
      const send = await route();
      await expect(
        send(composer(messageId, { chatId }), harness().deps),
      ).resolves.toEqual({ disposition: 'dispatched' });
    }
    async function stopRoute(): Promise<
      typeof SendLaunchModule.stopDaemonLaunchedTurn
    > {
      return (await import('../daemon-chat-send-launch'))
        .stopDaemonLaunchedTurn;
    }
    const cancel = (chatId: string, extra: object = {}): never =>
      ({
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        chatId,
        ...extra,
      }) as never;
    const deps = (
      stop: jest.Mock,
      extra: object = {},
    ): Parameters<typeof SendLaunchModule.stopDaemonLaunchedTurn>[1] =>
      ({
        caller: () => windowCaller,
        oneWindow: false,
        route: () => 'daemon',
        platform: () => 'win32',
        stop,
        ...extra,
      }) as never;

    it('Stop sends core.chat.turn.cancel with the exact attempt arm of the launched turn, once', async () => {
      const stopTurn = await stopRoute();
      await launched('stop-1', 's-1');
      const stop = stopper([answering('stopped')]);
      await expect(stopTurn(cancel('stop-1'), deps(stop))).resolves.toEqual({});
      expect(stop).toHaveBeenCalledTimes(1);
      expect(firstArg(stop.mock.calls[0])).toEqual({
        chatId: 'stop-1',
        reason: 'user',
        attempt: {
          scope,
          messageId: 's-1',
          eventNamespace: 'initial',
          attemptRef: 'att-1',
          admissionGeneration: 1,
          turnRunId: 'run-1',
          stopRequestId: 'chat-stop:att-1',
        },
      });
      // The binding is spent: the next Stop keeps the INTERIM body.
      await expect(
        stopTurn(cancel('stop-1'), deps(stop)),
      ).resolves.toBeUndefined();
      expect(stop).toHaveBeenCalledTimes(1);

      // An exact Stop of that turn answers stop_requested.
      await launched('stop-1b', 's-1b');
      await expect(
        stopTurn(
          cancel('stop-1b', { expectedUserMessageId: 's-1b' }),
          deps(stop),
        ),
      ).resolves.toEqual({ outcome: 'stop_requested' });
    });

    it('only a still-paired plain remote Stop dismisses a waiting retry', async () => {
      const stopTurn = await stopRoute();
      const stop = jest.fn();
      const cancelRetry = jest.fn().mockResolvedValue(undefined);
      const remote = deps(stop, {
        caller: () =>
          remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 9 }, [
            'core.chat.write',
          ]),
        remoteStopAuthorized: () => true,
        cancelRetry,
      });
      const request = cancel('remote-stop');
      await stopTurn(request, { ...remote, remoteStopAuthorized: () => false });
      await stopTurn(request, { ...remote, oneWindow: true });
      await stopTurn(
        cancel('remote-stop', { expectedUserMessageId: 'another' }),
        remote,
      );
      expect(cancelRetry).not.toHaveBeenCalled();
      await expect(stopTurn(request, remote)).resolves.toBeUndefined();
      expect(cancelRetry).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();
    });

    it('a chat with no launch, an exact Stop of another turn, a remote, one-window or in_process Stop never sends the attempt arm', async () => {
      const stopTurn = await stopRoute();
      await launched('stop-2', 's-2');
      const stop = stopper([answering('stopped')]);
      const misses: [string, never, object][] = [
        ['another chat', cancel('stop-2-other'), {}],
        [
          'an exact Stop of another turn',
          cancel('stop-2', { expectedUserMessageId: 'other-turn' }),
          {},
        ],
        [
          'a Remote Control device',
          cancel('stop-2'),
          {
            caller: () =>
              remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 9 }, [
                'core.chat.write',
              ]),
          },
        ],
        ['a one-window session', cancel('stop-2'), { oneWindow: true }],
        ['no sender', cancel('stop-2'), { caller: () => undefined }],
        ['in process', cancel('stop-2'), { route: () => 'in_process' }],
      ];
      for (const [label, request, extra] of misses)
        expect([label, await stopTurn(request, deps(stop, extra))]).toEqual([
          label,
          undefined,
        ]);
      expect(stop).not.toHaveBeenCalled();
      // Near miss: the launching window's own Stop sends it.
      await expect(stopTurn(cancel('stop-2'), deps(stop))).resolves.toEqual({});
      expect(stop).toHaveBeenCalledTimes(1);
    });

    it('an attempt that already settled keeps the INTERIM Stop; a refused launch holds no binding', async () => {
      const stopTurn = await stopRoute();
      await launched('stop-3', 's-3');
      const settled = stopper([answering('already_settled')]);
      await expect(
        stopTurn(cancel('stop-3'), deps(settled)),
      ).resolves.toBeUndefined();
      expect(settled).toHaveBeenCalledTimes(1);

      const send = await route();
      const refused = harness({
        launched: () =>
          Promise.resolve({
            ...binding,
            disposition: 'rejected',
            reason: 'harness_unavailable',
          }),
      });
      await expect(
        send(composer('s-3b', { chatId: 'stop-3b' }), refused.deps),
      ).rejects.toBeInstanceOf(CanopyOperationError);
      const unused = stopper([answering('stopped')]);
      await expect(
        stopTurn(cancel('stop-3b'), deps(unused)),
      ).resolves.toBeUndefined();
      expect(unused).not.toHaveBeenCalled();
    });

    it('a send parked behind a running turn binds its own attempt: each Stop reaches its own turn, a plain Stop the running one, and a refused parked launch leaves the running binding', async () => {
      const stopTurn = await stopRoute();
      const send = await route();
      const attemptOf = (n: string): object => ({
        attemptRef: `att-${n}`,
        admissionGeneration: 1,
        turnRunId: `run-${n}`,
        durableRevision: 2,
      });
      const parked =
        (n: string): (() => Promise<unknown>) =>
        () =>
          Promise.resolve({
            disposition: 'parked',
            ...attemptOf(n),
            queueEntryId: `q-${n}`,
            blockingTurnId: 'run-a',
            queueRevision: 3,
          });
      const launch = async (
        chatId: string,
        messageId: string,
        result: () => Promise<unknown>,
      ): Promise<unknown> =>
        send(
          composer(messageId, { chatId }),
          harness({ launched: result }).deps,
        );
      const stoppedRef = (stop: jest.Mock, at: number): unknown =>
        (firstArg(stop.mock.calls[at]) as { attempt: { attemptRef: string } })
          .attempt.attemptRef;
      const runningA = (): Promise<unknown> =>
        Promise.resolve({ disposition: 'accepted', ...attemptOf('a') });

      // Exact Stops: B (parked) then A (running), each its own attempt.
      await launch('park-1', 'a-1', runningA);
      await launch('park-1', 'b-1', parked('b'));
      const exact = stopper([answering('stopped')]);
      await expect(
        stopTurn(
          cancel('park-1', { expectedUserMessageId: 'b-1' }),
          deps(exact),
        ),
      ).resolves.toEqual({ outcome: 'stop_requested' });
      await expect(
        stopTurn(
          cancel('park-1', { expectedUserMessageId: 'a-1' }),
          deps(exact),
        ),
      ).resolves.toEqual({ outcome: 'stop_requested' });
      expect([stoppedRef(exact, 0), stoppedRef(exact, 1)]).toEqual([
        'att-b',
        'att-a',
      ]);

      // A plain Stop stops the running turn A, never the parked B; B keeps
      // its binding for its own Stop.
      await launch('park-2', 'a-2', runningA);
      await launch('park-2', 'b-2', parked('b'));
      const plain = stopper([answering('stopped')]);
      await expect(stopTurn(cancel('park-2'), deps(plain))).resolves.toEqual(
        {},
      );
      expect(stoppedRef(plain, 0)).toBe('att-a');
      await expect(
        stopTurn(
          cancel('park-2', { expectedUserMessageId: 'b-2' }),
          deps(plain),
        ),
      ).resolves.toEqual({ outcome: 'stop_requested' });
      expect(stoppedRef(plain, 1)).toBe('att-b');

      // A settled meanwhile: the plain Stop goes on to B, which now runs.
      await launch('park-3', 'a-3', runningA);
      await launch('park-3', 'b-3', parked('b'));
      const after = stopper([
        answering('already_settled'),
        answering('stopped'),
      ]);
      await expect(stopTurn(cancel('park-3'), deps(after))).resolves.toEqual(
        {},
      );
      expect([stoppedRef(after, 0), stoppedRef(after, 1)]).toEqual([
        'att-a',
        'att-b',
      ]);

      // A parked launch that comes back rejected or stopped drops only its
      // own binding: A's Stop still reaches A.
      for (const disposition of ['rejected', 'stopped']) {
        const chat = `park-4-${disposition}`;
        await launch(chat, 'a-4', runningA);
        await expect(
          launch(chat, 'b-4', () =>
            Promise.resolve({
              disposition,
              ...attemptOf('b'),
              reason: 'harness_unavailable',
            }),
          ),
        ).rejects.toBeInstanceOf(CanopyOperationError);
        const kept = stopper([answering('stopped')]);
        await expect(
          stopTurn(cancel(chat, { expectedUserMessageId: 'b-4' }), deps(kept)),
        ).resolves.toBeUndefined();
        await expect(stopTurn(cancel(chat), deps(kept))).resolves.toEqual({});
        expect(kept).toHaveBeenCalledTimes(1);
        expect(stoppedRef(kept, 0)).toBe('att-a');
      }
    });

    it('a plain Stop never withdraws a parked send whose blocking turn runs with no binding here: the INTERIM Stop runs and the parked send keeps its binding', async () => {
      const stopTurn = await stopRoute();
      const send = await route();
      const parkedB = (blockingTurnId: string) => (): Promise<unknown> =>
        Promise.resolve({
          disposition: 'parked',
          attemptRef: 'att-b',
          admissionGeneration: 1,
          turnRunId: 'run-b',
          durableRevision: 2,
          queueEntryId: 'q-b',
          blockingTurnId,
          queueRevision: 3,
        });
      // A runs on the daemon with no binding on this computer (main
      // restarted, or A's binding was evicted); B is parked behind A.
      await expect(
        send(
          composer('b-5', { chatId: 'unbound-5' }),
          harness({ launched: parkedB('run-a-unbound') }).deps,
        ),
      ).resolves.toEqual({ disposition: 'dispatched' });
      const plain = stopper([answering('stopped')]);
      await expect(
        stopTurn(cancel('unbound-5'), deps(plain)),
      ).resolves.toBeUndefined();
      expect(plain).not.toHaveBeenCalled();
      // B is untouched: its own exact Stop still reaches it.
      await expect(
        stopTurn(
          cancel('unbound-5', { expectedUserMessageId: 'b-5' }),
          deps(plain),
        ),
      ).resolves.toEqual({ outcome: 'stop_requested' });
      expect(plain).toHaveBeenCalledTimes(1);
      expect(
        (firstArg(plain.mock.calls[0]) as { attempt: { attemptRef: string } })
          .attempt.attemptRef,
      ).toBe('att-b');

      // A bound turn that settled is not B's blocker: B is not reached.
      await launched('unbound-6', 'x-6');
      await expect(
        send(
          composer('b-6', { chatId: 'unbound-6' }),
          harness({ launched: parkedB('run-a-unbound') }).deps,
        ),
      ).resolves.toEqual({ disposition: 'dispatched' });
      const settled = stopper([answering('already_settled')]);
      await expect(
        stopTurn(cancel('unbound-6'), deps(settled)),
      ).resolves.toBeUndefined();
      expect(settled).toHaveBeenCalledTimes(1);
      expect(
        (
          firstArg(settled.mock.calls[0]) as {
            attempt: { attemptRef: string };
          }
        ).attempt.attemptRef,
      ).toBe('att-1');
    });

    it('a lost Stop reply keeps the binding, and the retry replays the same stopRequestId', async () => {
      const stopTurn = await stopRoute();
      await launched('stop-4', 's-4');
      const stop = stopper([lostReply, answering('stopped')]);
      await expect(
        refusal(stopTurn(cancel('stop-4'), deps(stop))),
      ).resolves.toMatchObject({ kind: 'unavailable' });
      await expect(stopTurn(cancel('stop-4'), deps(stop))).resolves.toEqual({});
      const ids = stop.mock.calls.map(
        (call: unknown) =>
          (firstArg(call) as { attempt: { stopRequestId: string } }).attempt
            .stopRequestId,
      );
      expect(ids).toEqual(['chat-stop:att-1', 'chat-stop:att-1']);
    });
  });
});

describe("a caller's agent-sender facts never ride main's proven peer (CAN-9909 SO-1)", () => {
  const key = 'so1-agent';
  const ordinary = {
    scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
    commandId: key,
    chatId: 'chat-1',
    messageId: 'msg-1',
    text: 'From another agent',
    _meta: { idempotencyKey: key },
  };
  const params = {
    ...ordinary,
    agentSend: {
      version: 1,
      agentSent: {
        sender: { kind: 'bot', botId: 'b', taskId: 't', chatId: 'c' },
        chatTitle: 'Bot chat',
        projectLabel: '',
      },
      provenance: {
        version: 1,
        capturedAt: '2026-12-17T00:00:00.000Z',
        acceptedInputId: 'msg-1',
        sender: { kind: 'bot', botId: 'b', taskId: 't', chatId: 'c' },
        owner: { kind: 'none' },
      },
      hiddenContext: { kind: 'agent-sender-context', text: 'ctx' },
    },
  };
  const context = {
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:7',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['core.chat.read', 'core.chat.write'],
    },
    metadata: { idempotencyKey: key },
    signal: new AbortController().signal,
  } as never;
  const refused = {
    payload: {
      kind: 'capability_unavailable',
      details: { reason: 'agent_sender_unverifiable' },
    },
  };

  it.each(['daemon', 'in_process'] as const)(
    'the %s route refuses it before the daemon or the in-process port sees it',
    async (route) => {
      const messaging = await import('../daemon-chat-messaging-route');
      const daemonSend = jest.fn();
      const inProcess = jest.fn();
      const send = messaging.routeChatMessagingInstructions(
        { 'core.chat.message.send': inProcess },
        (_scope, run) => run(),
        {
          route: () => route,
          platform: () => 'win32',
          daemon: { send: daemonSend },
        },
      );
      await expect(
        (async (): Promise<unknown> =>
          send['core.chat.message.send'](params as never, context))(),
      ).rejects.toMatchObject(refused);
      expect(daemonSend).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it('refuses caller sender facts before opening the cloud connection and keeps agent_sender_unverifiable on the renderer-facing relay reply', async () => {
    const { webCoreRelayRefuseParams } =
      await import('../renderer-relay/web-core-relay-definitions');
    const { createWebCoreRendererRelay } =
      await import('../../ipc/canopy-core-relay');
    const { routeRendererRelayRequest } =
      await import('../renderer-relay/relay-authority');
    const { createCanopyCoreRelayApi } =
      await import('../../../preload/api/canopy-core-relay-api');
    const { relayableErrorDetails } =
      await import('../../../shared/canopy-core-relay');
    const { WEB_CORE_AUTHORITY_ID } =
      await import('@canopy/protocol/authority-qualified-id');

    await expect(
      Promise.resolve().then(() =>
        webCoreRelayRefuseParams('core.chat.message.send', params),
      ),
    ).rejects.toMatchObject(refused);
    expect(
      webCoreRelayRefuseParams('core.chat.message.send', ordinary),
    ).toBeNull();

    // Shared sanitizer allowlists only the exact fixed reason and strips extras,
    // including an allowlisted secret-refusal field that must not piggyback on it.
    expect(
      relayableErrorDetails({
        reason: 'agent_sender_unverifiable',
        extra: 'dropped',
      }),
    ).toEqual({ reason: 'agent_sender_unverifiable' });
    expect(
      relayableErrorDetails({
        field: 'values.API_KEY',
        reason: 'agent_sender_unverifiable',
        extra: 'dropped',
      }),
    ).toEqual({ reason: 'agent_sender_unverifiable' });
    expect(relayableErrorDetails({ reason: 'other_reason' })).toBeUndefined();

    // End-to-end renderer-facing reply through main's web-core relay + preload.
    const bindingProvider = jest.fn();
    const localRelay = {
      invoke: jest.fn(),
      follows: jest.fn(() => false),
      dispose: jest.fn(),
    };
    const webCoreRelay = createWebCoreRendererRelay({
      bindingProvider,
      resolveSurface: () => ({
        surface: 'main',
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:7',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.chat.read', 'core.chat.write'],
        },
      }),
    });
    const frame = {
      url: 'canopy://app',
      detached: false,
      isDestroyed: (): boolean => false,
    };
    const fakeEvent: RendererRelayEvent = {
      sender: {
        id: 7,
        mainFrame: frame,
        getURL: (): string => frame.url,
        isDestroyed: (): boolean => false,
        on: jest.fn(),
        removeListener: jest.fn(),
      },
      senderFrame: frame,
    };
    const preloadApi = createCanopyCoreRelayApi({
      invoke: (_channel: string, request: unknown) =>
        routeRendererRelayRequest(
          { local: localRelay, webCore: webCoreRelay },
          fakeEvent,
          request,
        ),
    });
    try {
      const reply = await preloadApi.invoke({
        authority: WEB_CORE_AUTHORITY_ID,
        kind: 'request',
        method: 'core.chat.message.send',
        params,
      });
      expect(reply).toMatchObject({
        ok: false,
        error: {
          kind: 'capability_unavailable',
          details: { reason: 'agent_sender_unverifiable' },
          retry: { kind: 'never' },
        },
      });
      expect(bindingProvider).not.toHaveBeenCalled();
      expect(localRelay.invoke).not.toHaveBeenCalled();
    } finally {
      webCoreRelay.dispose();
    }
  });

  it('the cloud relay refuses caller facts before skill sync or forwarding', async () => {
    const { withCloudChatSendHook } =
      await import('../../canopy-cloud/cloud-chat-send-hook');
    const send = jest.fn().mockResolvedValue(undefined);
    const accountId = jest.fn().mockResolvedValue(null);
    const connection = withCloudChatSendHook(
      {
        connectionId: 'cloud',
        signal: new AbortController().signal,
        send,
        receive: jest.fn(),
        openChannel: jest.fn(),
        onChannel: jest.fn(),
        close: jest.fn(),
      },
      {
        accountId,
        hasKeepInStepSkills: jest.fn(),
        selectedItemIds: jest.fn(),
        keepInStep: jest.fn(),
        recordNotices: jest.fn(),
        pruneNotices: jest.fn(),
      },
    );
    const frame = {
      jsonrpc: '2.0' as const,
      method: 'core.chat.message.send' as const,
      id: 1,
      params,
    };
    await expect(connection.send(frame)).rejects.toMatchObject(refused);
    expect(accountId).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await connection.send({ ...frame, params: ordinary });
    expect(accountId).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('the in-process adapter refuses it before any command reaches the chat port', async () => {
    const { createCoreChatMessageAdapter } =
      await import('../core-chat-message-command-adapter');
    const command = jest.fn();
    const adapter = createCoreChatMessageAdapter(
      () => ({ command }) as never,
    ) as {
      instructions: Record<
        string,
        (params: never, context: never) => Promise<unknown>
      >;
    };
    await expect(
      (async (): Promise<unknown> =>
        adapter.instructions['core.chat.message.send']?.(
          params as never,
          context,
        ))(),
    ).rejects.toMatchObject(refused);
    await expect(
      (async (): Promise<unknown> =>
        adapter.instructions['core.chat.message.send']?.(
          { ...params, revision: 1 } as never,
          context,
        ))(),
    ).rejects.toMatchObject(refused);
    expect(command).not.toHaveBeenCalled();
  });
});
