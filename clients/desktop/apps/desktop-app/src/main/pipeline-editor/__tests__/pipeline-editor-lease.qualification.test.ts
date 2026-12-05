import type { PipelineSaveInput } from '@canopy/execution-engine/types/pipeline';
import type * as PipelineDefinitionDispatch from '../../canopy-runtime/pipeline-definition-dispatch';

let mockBoundTools: readonly string[] = [];
// Background execution contexts, which make a turn's owner selectable.
let mockContextsEnabled = false;
jest.mock('../../services/background-execution-context', () => ({
  backgroundExecutionContextEnabled: (): boolean => mockContextsEnabled,
}));
jest.mock('../../agents/session-manager', () => ({
  getActiveSessionCapabilityProfile: (): {
    interfaceTools: readonly string[];
  } => ({ interfaceTools: mockBoundTools }),
}));

// The runtime each automation change dispatches with.
const mockResourceRuntimes: unknown[] = [];
jest.mock('../../canopy-tools/resource-actions', () => ({
  dispatchAgentResourceAction: (
    _action: unknown,
    runtime: unknown,
  ): unknown => {
    mockResourceRuntimes.push(runtime);
    return Promise.resolve({ ok: true });
  },
}));

const mockInstruction = jest.fn<
  Promise<unknown>,
  [string, Record<string, unknown>]
>();
jest.mock('../../canopy-runtime/desktop-runtime-access', () => ({
  getDesktopCanopyRuntime: (): { instruction: jest.Mock } => ({
    instruction: mockInstruction,
  }),
}));
jest.mock('../../pipelines/pipeline-service', () => ({
  getStoredPipelineBySource: (): { success: false } => ({ success: false }),
}));
jest.mock('../../pipelines/pipeline-local-metadata-store', () => ({
  readPipelineLocalMetadata: (): object => ({}),
}));
// The editor's Save button path: the owner rules around it are unchanged by
// CAN-5822; the write itself is the canonical upsert.
// Every saveEditorPipeline call's arguments past the input.
const mockSaveArgs: unknown[][] = [];
jest.mock('../../pipelines/pipeline-handlers', () => ({
  saveEditorPipeline: (input: PipelineSaveInput, ...rest: unknown[]): unknown =>
    mockSaveArgs.push(rest) &&
    jest
      .requireActual<
        typeof PipelineDefinitionDispatch
      >('../../canopy-runtime/pipeline-definition-dispatch')
      .saveUserPipeline({
        ...(input.id ? { id: input.id } : {}),
        ...(input.expectedRevision === undefined
          ? {}
          : { expectedRevision: input.expectedRevision }),
        name: input.name,
        description: input.description,
        icon: input.icon,
        content: input.content,
      }),
  updateSharedPipelineFromEditor: jest.fn(),
}));

import {
  InterfaceToolRegistry,
  type InterfaceToolCall,
} from '@canopy/core-runtime/node/client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  interfaceToolDescriptor,
  INTERFACE_TOOL_NAMES,
  PIPELINE_EDITOR_TOOL_INPUT_MAX_BYTES,
  type InterfaceToolName,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import { setSessionInterfaceToolRegistry } from '../../agents/interface-tool-binding';
import { pipelineEditorSurfaceUnavailableResponse } from '../../ipc/pipeline-editor';
import { buildPipelineEditorDynamicToolSpecs } from '../codex-dynamic-tools';
import { executePipelineEditorTool } from '../tool-executor';
import {
  createPipelineEditorToolRuntime,
  type PipelineEditorToolRuntime,
} from '../runtime';
import {
  WorkflowTurnOwnerChangedError,
  setWorkflowScopeOwnerSourcesForTesting,
  setWorkflowScopeSelectedOwnerReader,
} from '../workflow-scope-access';
import {
  PipelineEditorTurnSupersededError,
  assertPipelineEditorTurnCurrent,
  bindPipelineEditorTurn,
  currentPipelineEditorTurn,
  resetPipelineEditorTurnsForTesting,
  runningPipelineEditorTurn,
} from '../editor-turns';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { noteWorkflowAssistantInput } from '../turn-initiator';

const EDITOR_TOOLS: readonly InterfaceToolName[] = INTERFACE_TOOL_NAMES.filter(
  (name) => name.startsWith('ui.pipeline_editor.'),
);
const CHAT_ID = 'editor-chat';

type Responder = (call: InterfaceToolCall) => Record<string, unknown> | null;

interface Lease {
  registry: InterfaceToolRegistry;
  calls: InterfaceToolCall[];
}

/** The main window's lease; `respond` answers each delivered call, or leaves it pending with null. */
function mainWindowLease(respond: Responder): Lease {
  const registry = new InterfaceToolRegistry();
  const calls: InterfaceToolCall[] = [];
  registry.openLease(
    { leaseId: 'main-1', surface: 'main', interfaceKind: 'desktop' },
    {
      deliver: (call) => {
        calls.push(call);
        const reply = respond(call);
        if (reply)
          queueMicrotask(() =>
            registry.reply('main-1', call.callId, {
              requestId: call.callId,
              ...reply,
            }),
          );
        return true;
      },
      cancel: () => undefined,
    },
  );
  registry.register('main-1', {
    tools: EDITOR_TOOLS.map((name) => interfaceToolDescriptor(name)),
    _meta: { idempotencyKey: 'main-tools' },
  });
  setSessionInterfaceToolRegistry(registry);
  return { registry, calls };
}

/** The root message of the turn the chat has running. */
let runningTurn = 'person-message';

function runtime(
  getMainWindow = jest.fn((): null => null),
): PipelineEditorToolRuntime {
  return createPipelineEditorToolRuntime(
    { getMainWindow, readTurnUserMessageId: () => runningTurn },
    {
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: PIPELINE_EDITOR_WORKTREE_ID,
      chatId: CHAT_ID,
      providerType: 'claude',
    },
  );
}

const draft: Pipeline = {
  name: 'Nightly',
  description: 'Runs at night',
  icon: 'moon',
  on: 'dispatch',
  jobs: { build: { steps: [{ run: 'echo hi' }] } },
} as unknown as Pipeline;

function definition(revision: number): object {
  return {
    definition: {
      definitionId: 'pipe-1',
      name: 'Nightly',
      description: 'Runs at night',
      icon: 'moon',
      revision,
      triggerTypes: ['dispatch'],
      executionScopes: ['worktree'],
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
    },
  };
}

function saveReply(snapshotId = 'snap-1'): Record<string, unknown> {
  return {
    ok: true,
    originChatId: CHAT_ID,
    pipelineYaml: 'name: Nightly\n',
    isDirty: true,
    validation: [],
    readonly: false,
    snapshot: {
      id: snapshotId,
      target: { persistedId: 'pipe-1', source: 'user', revision: 4 },
      pipeline: draft,
    },
  };
}

beforeEach(() => {
  mockBoundTools = EDITOR_TOOLS;
  mockInstruction.mockReset();
  // The person started the running turn, from the assistant's composer.
  runningTurn = 'person-message';
  noteWorkflowAssistantInput(CHAT_ID, runningTurn, true);
});
afterEach(() => setSessionInterfaceToolRegistry(null));

describe('pipeline editor tools through the interface lease (CAN-5822)', () => {
  it('every editor tool reaches the window only through its lease', async () => {
    const getMainWindow = jest.fn((): null => null);
    const lease = mainWindowLease((call) => ({
      ok: true,
      originChatId: call.input.originChatId,
      ...(call.toolName === 'ui.pipeline_editor.list' ? { pipelines: [] } : {}),
    }));
    const editor = runtime(getMainWindow);
    const locator = { pipelineId: 'pipe-1' };
    const results = [
      await editor.dispatchEditorAction({ type: 'pipeline.list' }, 'r-list'),
      await editor.dispatchEditorAction(
        { type: 'pipeline.open', locator },
        'r-open',
      ),
      await editor.dispatchEditorAction({ type: 'pipeline.create' }, 'r-new'),
      await editor.requestEditorState('r-state'),
      await editor.dispatchEditorAction(
        { type: 'navigation.to_list' },
        'r-list-view',
      ),
    ];
    expect(lease.calls.map((call) => call.toolName)).toEqual([
      'ui.pipeline_editor.list',
      'ui.pipeline_editor.open',
      'ui.pipeline_editor.create',
      'ui.pipeline_editor.get_current',
      'ui.pipeline_editor.to_list',
    ]);
    expect(lease.calls[1]?.input).toEqual({ locator, originChatId: CHAT_ID });
    expect(results.map((result) => result.requestId)).toEqual([
      'r-list',
      'r-open',
      'r-new',
      'r-state',
      'r-list-view',
    ]);
    for (const result of results) {
      expect(result.ok).toBe(true);
      expect(result.originChatId).toBe(CHAT_ID);
    }
    expect(getMainWindow).not.toHaveBeenCalled();
  });

  it('an unbound session never reaches the registry', async () => {
    const lease = mainWindowLease(() => ({ ok: true }));
    mockBoundTools = [];
    const result = await executePipelineEditorTool(
      'pipeline_get_current',
      {},
      runtime(),
      { toolUseId: 'tool-1' },
    );
    expect(lease.calls).toEqual([]);
    expect(JSON.parse(result.text)).toEqual(
      pipelineEditorSurfaceUnavailableResponse('tool-1'),
    );
    expect(result.isError).toBe(true);
  });

  it('with no lease the editor tools and SavePipeline are absent and the other tools remain', () => {
    const names = (interfaceTools: readonly InterfaceToolName[]): string[] =>
      buildPipelineEditorDynamicToolSpecs({
        interfaceTools,
        // The shared editor chat, whose tools are pinned here.
        scope: {
          projectId: PIPELINE_EDITOR_PROJECT_ID,
          worktreeId: PIPELINE_EDITOR_WORKTREE_ID,
        },
      }).map((spec) => spec.name);
    const all = names(EDITOR_TOOLS);
    const unbound = names([]);
    expect(all).toHaveLength(15);
    expect(
      unbound.map((name) => name.replace(/^.*_pipeline_editor_/, '')),
    ).toEqual([
      'ask_user_question',
      'pipeline_get_action_definition',
      'automation_list',
      'automation_get',
      'automation_create',
      'automation_update',
      'search_deferred_tools',
      'load_deferred_tools',
    ]);
    expect(all.filter((name) => unbound.includes(name))).toEqual(unbound);
    // SavePipeline needs both halves of a save.
    expect(
      names(['ui.pipeline_editor.prepare_save']).some((name) =>
        name.endsWith('_pipeline_save'),
      ),
    ).toBe(false);
  });

  it("an agent save writes through the canonical upsert with the editor's loaded revision", async () => {
    mockInstruction.mockResolvedValue(definition(5));
    const lease = mainWindowLease((call) =>
      call.toolName === 'ui.pipeline_editor.prepare_save'
        ? saveReply()
        : { ok: true },
    );
    const result = await runtime().dispatchEditorAction(
      { type: 'pipeline.save' },
      'r-save',
    );
    expect(mockInstruction).toHaveBeenCalledTimes(1);
    const [operation, params] = mockInstruction.mock.calls[0] ?? [];
    expect(operation).toBe('core.pipeline.definition.upsert');
    expect(params).toMatchObject({
      definitionId: 'pipe-1',
      expectedRevision: 4,
      source: 'user',
      document: { pipeline: draft },
    });
    expect(lease.calls.map((call) => call.toolName)).toEqual([
      'ui.pipeline_editor.prepare_save',
      'ui.pipeline_editor.adopt_saved',
    ]);
    expect(lease.calls[1]?.input).toMatchObject({
      snapshotId: 'snap-1',
      saved: { kind: 'stored', info: { id: 'pipe-1', revision: 5 } },
    });
    expect(result).toEqual({
      requestId: 'r-save',
      ok: true,
      originChatId: CHAT_ID,
      pipelineYaml: 'name: Nightly\n',
      isDirty: false,
      validation: [],
      readonly: false,
    });
  });

  it("a turn the person didn't start saves nothing and the editor keeps its draft", async () => {
    // A turn rooted at a message the person didn't send, such as one the
    // provider started on its own after their turn.
    runningTurn = 'provider-wakeup';
    const lease = mainWindowLease((call) =>
      call.toolName === 'ui.pipeline_editor.prepare_save'
        ? saveReply()
        : { ok: true },
    );
    const result = await runtime().dispatchEditorAction(
      { type: 'pipeline.save' },
      'r-unattended-save',
    );
    expect(mockInstruction).not.toHaveBeenCalled();
    expect(lease.calls.map((call) => call.toolName)).toEqual([
      'ui.pipeline_editor.prepare_save',
      'ui.pipeline_editor.adopt_saved',
    ]);
    expect(lease.calls[1]?.input).not.toHaveProperty('saved');
    expect(result).toMatchObject({ ok: false, isDirty: true });
  });

  it('SetPipelineYaml applies in the window and saves the applied draft through core', async () => {
    mockInstruction.mockResolvedValue(definition(5));
    const lease = mainWindowLease((call) =>
      call.toolName === 'ui.pipeline_editor.set_yaml'
        ? saveReply('snap-yaml')
        : { ok: true },
    );
    const result = await runtime().dispatchEditorAction(
      { type: 'pipeline.set_yaml', yaml: 'name: Nightly\n' },
      'r-yaml',
    );
    expect(lease.calls[0]?.input).toEqual({
      yaml: 'name: Nightly\n',
      originChatId: CHAT_ID,
    });
    expect(mockInstruction.mock.calls[0]?.[1]).toMatchObject({
      expectedRevision: 4,
    });
    expect(lease.calls[1]?.input).toMatchObject({ snapshotId: 'snap-yaml' });
    expect(result.ok).toBe(true);
    expect(result.isDirty).toBe(false);
  });

  it('SetPipelineYaml, GetCurrentPipeline and SavePipeline handle large workflows up to the 1 MiB document limit', async () => {
    // The saved row core returns carries the large draft's metadata.
    const largeDescription = 'd'.repeat(400_000);
    const saved = definition(6) as { definition: Record<string, unknown> };
    mockInstruction.mockResolvedValue({
      definition: { ...saved.definition, description: largeDescription },
    });
    const largeRun = 'a'.repeat(700_000);
    const largeDraft = {
      ...draft,
      jobs: { build: { steps: [{ run: largeRun }] } },
    } as unknown as Pipeline;
    const largeYaml = `pipeline:\n  name: Nightly\n  on: dispatch\n  jobs:\n    build:\n      steps:\n        - run: ${largeRun}\n`;
    const largeSaveReply = {
      ok: true,
      originChatId: CHAT_ID,
      pipelineYaml: largeYaml,
      isDirty: true,
      validation: [],
      readonly: false,
      snapshot: {
        id: 'snap-large',
        target: { persistedId: 'pipe-1', source: 'user', revision: 5 },
        pipeline: largeDraft,
      },
    };
    const lease = mainWindowLease((call) => {
      if (call.toolName === 'ui.pipeline_editor.get_current') {
        return {
          ok: true,
          originChatId: CHAT_ID,
          pipelineYaml: largeYaml,
          isDirty: false,
          validation: [],
          readonly: false,
        };
      }
      if (
        call.toolName === 'ui.pipeline_editor.set_yaml' ||
        call.toolName === 'ui.pipeline_editor.prepare_save'
      ) {
        return largeSaveReply;
      }
      return { ok: true };
    });

    const current = await runtime().requestEditorState('r-large-get');
    expect(current.ok).toBe(true);
    expect(current.pipelineYaml).toBe(largeYaml);

    const setResult = await runtime().dispatchEditorAction(
      { type: 'pipeline.set_yaml', yaml: largeYaml },
      'r-large-set',
    );
    expect(setResult.ok).toBe(true);
    expect(setResult.isDirty).toBe(false);

    const saveResult = await runtime().dispatchEditorAction(
      { type: 'pipeline.save' },
      'r-large-save',
    );
    expect(saveResult.ok).toBe(true);
    expect(saveResult.isDirty).toBe(false);
    // Both saves reach the window's adopt_saved with the large saved row.
    const adopted = lease.calls.filter(
      (call) => call.toolName === 'ui.pipeline_editor.adopt_saved',
    );
    expect(adopted).toHaveLength(2);
    for (const call of adopted)
      expect(call.input).toMatchObject({
        saved: {
          kind: 'stored',
          info: { revision: 6, description: largeDescription },
        },
      });

    const oversized = await runtime().dispatchEditorAction(
      {
        type: 'pipeline.set_yaml',
        yaml: 'x'.repeat(PIPELINE_EDITOR_TOOL_INPUT_MAX_BYTES + 1),
      },
      'r-oversized',
    );
    expect(oversized).toEqual({
      requestId: 'r-oversized',
      ok: false,
      error: 'The request is too large to send to the Pipeline Editor.',
    });
    expect(
      lease.calls.filter(
        (call) => call.toolName === 'ui.pipeline_editor.set_yaml',
      ),
    ).toHaveLength(1);
  });

  it('an agent save of a shared pipeline runs the pipelines:shared-update body with the draft YAML', async () => {
    const { updateSharedPipelineFromEditor } = jest.requireMock<{
      updateSharedPipelineFromEditor: jest.Mock<
        Promise<unknown>,
        [{ remoteId: string; rawPipeline: string }]
      >;
    }>('../../pipelines/pipeline-handlers');
    updateSharedPipelineFromEditor.mockResolvedValue({
      success: true,
      data: { id: 'remote-1', rawPipeline: 'pipeline:\n  name: Nightly\n' },
    });
    const reply = saveReply('snap-shared');
    const lease = mainWindowLease((call) =>
      call.toolName === 'ui.pipeline_editor.prepare_save'
        ? {
            ...reply,
            snapshot: {
              id: 'snap-shared',
              target: { sharedRemoteId: 'remote-1', source: 'shared' },
              pipeline: draft,
            },
          }
        : { ok: true },
    );
    const result = await runtime().dispatchEditorAction(
      { type: 'pipeline.save' },
      'r-shared',
    );
    // PIPELINE_CHANNELS.SHARED_UPDATE's body, not the canonical upsert.
    expect(mockInstruction).not.toHaveBeenCalled();
    const [shared] = updateSharedPipelineFromEditor.mock.calls[0] ?? [];
    expect(shared?.remoteId).toBe('remote-1');
    expect(shared?.rawPipeline).toContain('name: Nightly');
    expect(lease.calls[1]?.input).toMatchObject({
      snapshotId: 'snap-shared',
      saved: { kind: 'shared', detail: { id: 'remote-1' } },
    });
    // The share's document never rides the lease back to the window, so a
    // large pipeline stays within the lease's input limit.
    expect(JSON.stringify(lease.calls[1]?.input)).not.toContain('rawPipeline');
    expect(result.ok).toBe(true);
  });

  it('an agent save after a newer write is refused and the editor keeps its draft', async () => {
    mockInstruction.mockRejectedValue(
      new CanopyOperationError({
        kind: 'conflict',
        code: 'core.pipeline.revisionConflict',
        message: 'This workflow changed since it was loaded.',
        retry: { kind: 'after_refresh', resource: 'core.pipeline' },
      }),
    );
    const lease = mainWindowLease(() => saveReply());
    const result = await runtime().dispatchEditorAction(
      { type: 'pipeline.save' },
      'r-stale',
    );
    expect(mockInstruction.mock.calls[0]?.[1]).toMatchObject({
      expectedRevision: 4,
    });
    // The window is told the save failed, so it frees its save guard, and
    // has nothing to adopt.
    expect(lease.calls.map((call) => call.toolName)).toEqual([
      'ui.pipeline_editor.prepare_save',
      'ui.pipeline_editor.adopt_saved',
    ]);
    expect(lease.calls[1]?.input).toEqual({
      snapshotId: 'snap-1',
      originChatId: CHAT_ID,
    });
    expect(result).toEqual({
      requestId: 'r-stale',
      ok: false,
      originChatId: CHAT_ID,
      error: 'This workflow changed since it was loaded.',
      pipelineYaml: 'name: Nightly\n',
      isDirty: true,
      validation: [],
      readonly: false,
    });
  });

  it('a retried tool call joins or returns the first call and never saves twice', async () => {
    mockInstruction.mockResolvedValue(definition(5));
    const lease = mainWindowLease((call) =>
      call.toolName === 'ui.pipeline_editor.set_yaml'
        ? saveReply('snap-retry')
        : { ok: true },
    );
    const action = {
      type: 'pipeline.set_yaml',
      yaml: 'name: Nightly\n',
    } as const;
    const editor = runtime();
    const [first, joined] = await Promise.all([
      editor.dispatchEditorAction(action, 'r-retry'),
      editor.dispatchEditorAction(action, 'r-retry'),
    ]);
    const later = await runtime().dispatchEditorAction(action, 'r-retry');
    expect(joined).toEqual(first);
    expect(later).toEqual(first);
    expect(first.ok).toBe(true);
    expect(mockInstruction).toHaveBeenCalledTimes(1);
    expect(lease.calls.map((call) => call.toolName)).toEqual([
      'ui.pipeline_editor.set_yaml',
      'ui.pipeline_editor.adopt_saved',
    ]);
  });

  it('a draft naming an invalid pipeline or share id is refused before any save', async () => {
    for (const [index, target] of [
      { persistedId: '../user-pipeline', source: 'user', revision: 4 },
      { sharedRemoteId: 'remote/1', source: 'shared' },
    ].entries()) {
      const lease = mainWindowLease(() => ({
        ...saveReply(),
        snapshot: { id: 'snap-1', target, pipeline: draft },
      }));
      const result = await runtime().dispatchEditorAction(
        { type: 'pipeline.save' },
        `r-invalid-${index}`,
      );
      expect(result).toEqual({
        requestId: `r-invalid-${index}`,
        ok: false,
        error: 'The window returned an invalid result.',
      });
      expect(lease.calls.map((call) => call.toolName)).toEqual([
        'ui.pipeline_editor.prepare_save',
      ]);
    }
    expect(mockInstruction).not.toHaveBeenCalled();
  });

  it("lease loss returns today's unavailable response", async () => {
    const lease = mainWindowLease(() => null);
    const pending = runtime().requestEditorState('r-gone');
    for (let tick = 0; tick < 50 && lease.calls.length === 0; tick += 1)
      await new Promise((resolve) => setImmediate(resolve));
    expect(lease.calls).toHaveLength(1);
    lease.registry.endLease('main-1');
    await expect(pending).resolves.toEqual(
      pipelineEditorSurfaceUnavailableResponse('r-gone'),
    );
  });
});

// CAN-8244 phase 01f3: a Pipeline Editor turn's tools act for the workflow
// and owner it started on.
describe('per-turn identity of the editor tools', () => {
  const SCOPE = 'wf-6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d';
  // The owner's Library drawer scope, bound to no one workflow (phase 01g2).
  const LIBRARY_SCOPE = 'wf-1b2c3d4e-5f60-4718-9a2b-3c4d5e6f7081';
  const ORG_A: WorkspaceContext = {
    kind: 'organization',
    organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
  };
  let selected: WorkspaceContext;

  beforeEach(() => {
    selected = ORG_A;
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: (scopeId) =>
        Promise.resolve(
          scopeId === SCOPE || scopeId === LIBRARY_SCOPE ? ORG_A : null,
        ),
      selectedOwner: () => Promise.resolve(selected),
      workflowTargetKey: (scopeId) =>
        Promise.resolve(scopeId === SCOPE ? 'user:pipe-1' : null),
    });
    setWorkflowScopeSelectedOwnerReader(() => selected);
  });
  afterEach(() => {
    setWorkflowScopeOwnerSourcesForTesting(null);
    setWorkflowScopeSelectedOwnerReader(null);
    resetPipelineEditorTurnsForTesting();
  });

  const chatIn = (
    worktreeId: string,
  ): { projectId: string; worktreeId: string; chatId: string } => ({
    projectId: PIPELINE_EDITOR_PROJECT_ID,
    worktreeId,
    chatId: CHAT_ID,
  });
  // A runtime as a provider session holds it, reading the chat's running
  // turn on every call; a turn is bound as dispatch binds it.
  const sessionRuntime = (worktreeId: string): PipelineEditorToolRuntime =>
    createPipelineEditorToolRuntime(
      {
        getMainWindow: (): null => null,
        readTurnUserMessageId: () => runningTurn,
      },
      {
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId,
        chatId: CHAT_ID,
        providerType: 'claude',
        getTurn: () => currentPipelineEditorTurn(chatIn(worktreeId)),
      },
    );
  const turnRuntime = async (
    worktreeId: string,
  ): Promise<PipelineEditorToolRuntime> => {
    await bindPipelineEditorTurn(chatIn(worktreeId), 'turn-1', 'new');
    return sessionRuntime(worktreeId);
  };

  it("the shared editor chat's tools act only while the turn's owner is selected", async () => {
    let switchDuringCall = false;
    const lease = mainWindowLease((call) => {
      if (switchDuringCall) selected = { kind: 'personal' };
      return {
        ok: true,
        originChatId: call.input.originChatId,
        pipelineYaml: 'name: Org A workflow\n',
        ...(call.toolName === 'ui.pipeline_editor.list'
          ? { pipelines: [{ pipelineId: 'org-a-pipe' }] }
          : {}),
      };
    });
    const editor = await turnRuntime(PIPELINE_EDITOR_WORKTREE_ID);
    await expect(editor.listPipelines('r-1')).resolves.toEqual([
      { pipelineId: 'org-a-pipe' },
    ]);
    expect(lease.calls.map((call) => call.input.originScopeId)).toEqual([
      undefined,
    ]);
    // Another owner selected: the turn's tools act no more.
    selected = { kind: 'personal' };
    await expect(editor.listPipelines('r-2')).rejects.toThrow(
      'Another owner was selected while this turn ran',
    );
    await expect(editor.requestEditorState('r-3')).resolves.toMatchObject({
      ok: false,
    });
    await expect(
      editor.dispatchEditorAction(
        { type: 'pipeline.set_yaml', yaml: 'name: x\n' },
        'r-4',
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(lease.calls).toHaveLength(1);
    // A read whose owner changed while it ran returns nothing.
    selected = ORG_A;
    switchDuringCall = true;
    const read = await editor.requestEditorState('r-5');
    expect(read).toMatchObject({ ok: false });
    expect(read.pipelineYaml).toBeUndefined();
  });

  it("the Library drawer's chat opens and creates workflows for its owner only", async () => {
    const lease = mainWindowLease((call) => ({
      ok: true,
      originChatId: call.input.originChatId,
    }));
    const editor = await turnRuntime(LIBRARY_SCOPE);
    await expect(
      editor.dispatchEditorAction(
        { type: 'pipeline.open', locator: { pipelineId: 'other' } },
        'l-1',
      ),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      editor.dispatchEditorAction({ type: 'pipeline.create' }, 'l-2'),
    ).resolves.toMatchObject({ ok: true });
    // It names no workflow scope, so it is bound to no one editor.
    expect(lease.calls.map((call) => call.input.originScopeId)).toEqual([
      undefined,
      undefined,
    ]);
    selected = { kind: 'personal' };
    await expect(
      editor.dispatchEditorAction({ type: 'pipeline.create' }, 'l-3'),
    ).resolves.toMatchObject({ ok: false });
    expect(lease.calls).toHaveLength(2);
  });

  it('a workflow chat names its scope and stays on its own workflow', async () => {
    const lease = mainWindowLease((call) => ({
      ok: true,
      originChatId: call.input.originChatId,
    }));
    const editor = await turnRuntime(SCOPE);
    await expect(editor.requestEditorState('w-1')).resolves.toMatchObject({
      ok: true,
    });
    expect(lease.calls[0]?.input.originScopeId).toBe(SCOPE);
    await expect(
      editor.dispatchEditorAction(
        { type: 'pipeline.open', locator: { pipelineId: 'other' } },
        'w-2',
      ),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      editor.dispatchEditorAction({ type: 'pipeline.create' }, 'w-3'),
    ).resolves.toMatchObject({ ok: false });
    expect(lease.calls).toHaveLength(1);
    // Its attachments are read only for its owner.
    const attachments = editor.workflowAttachments;
    if (!attachments) throw new Error('no workflow attachments');
    const blob = '0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9';
    await expect(attachments.read(blob)).resolves.toEqual({
      ok: false,
      reason: 'not_attached',
    });
    selected = { kind: 'personal' };
    await expect(attachments.read(blob)).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });
    await expect(editor.requestEditorState('w-4')).resolves.toMatchObject({
      ok: false,
    });
    expect(lease.calls).toHaveLength(1);
  });

  it('a reused session follows the running turn, and a resumed turn keeps its owner', async () => {
    const lease = mainWindowLease((call) => ({
      ok: true,
      originChatId: call.input.originChatId,
    }));
    const chat = chatIn(PIPELINE_EDITOR_WORKTREE_ID);
    // One runtime for the session's whole life, as a reused session keeps it.
    const editor = sessionRuntime(PIPELINE_EDITOR_WORKTREE_ID);
    await bindPipelineEditorTurn(chat, 'turn-1', 'new');
    await expect(editor.requestEditorState('s-1')).resolves.toMatchObject({
      ok: true,
    });
    // A retried call after the switch gets nothing, not its first result.
    selected = { kind: 'personal' };
    await expect(editor.requestEditorState('s-1')).resolves.toMatchObject({
      ok: false,
    });
    // The next turn, started under Personal, acts for Personal.
    await bindPipelineEditorTurn(chat, 'turn-2', 'new');
    await expect(editor.requestEditorState('s-2')).resolves.toMatchObject({
      ok: true,
    });
    // A dispatch whose chat the next one rebound never reaches the provider.
    expect(() => assertPipelineEditorTurnCurrent(chat, 'turn-1')).toThrow(
      PipelineEditorTurnSupersededError,
    );
    expect(() => assertPipelineEditorTurnCurrent(chat, 'turn-2')).not.toThrow();
    // A turn resumed after a tool reload keeps the owner it started with.
    selected = ORG_A;
    await expect(
      bindPipelineEditorTurn(chat, 'turn-2', 'resume'),
    ).rejects.toBeInstanceOf(WorkflowTurnOwnerChangedError);
    expect(lease.calls).toHaveLength(2);
  });

  it("an automatic retry acts for the failed turn's owner, not the one selected when it runs", async () => {
    const chat = chatIn(PIPELINE_EDITOR_WORKTREE_ID);
    await bindPipelineEditorTurn(chat, 'failed', 'new');
    selected = { kind: 'personal' };
    await expect(
      bindPipelineEditorTurn(chat, 'retry-1', 'retry'),
    ).rejects.toBeInstanceOf(WorkflowTurnOwnerChangedError);
    selected = ORG_A;
    await expect(
      bindPipelineEditorTurn(chat, 'retry-2', 'retry'),
    ).resolves.toMatchObject({
      originTurnId: 'retry-2',
      originOwner: ORG_A,
    });
  });

  it('a resumed turn whose chat a newer turn rebound is refused and leaves that binding', async () => {
    const chat = chatIn(PIPELINE_EDITOR_WORKTREE_ID);
    await bindPipelineEditorTurn(chat, 'retry', 'new');
    // A send under Personal binds the chat while the first turn reloads tools.
    selected = { kind: 'personal' };
    await bindPipelineEditorTurn(chat, 'manual', 'new');
    await expect(
      bindPipelineEditorTurn(chat, 'retry', 'resume'),
    ).rejects.toBeInstanceOf(PipelineEditorTurnSupersededError);
    expect(currentPipelineEditorTurn(chat)).toMatchObject({
      originTurnId: 'manual',
      originOwner: { kind: 'personal' },
    });
    expect(runningPipelineEditorTurn(chat, 'retry')).toMatchObject({
      originOwner: ORG_A,
    });
  });

  it("an automation change acts for its turn's owner, not the one selected when it runs", async () => {
    const chat = chatIn(PIPELINE_EDITOR_WORKTREE_ID);
    const editor = sessionRuntime(PIPELINE_EDITOR_WORKTREE_ID);
    await bindPipelineEditorTurn(chat, 'turn-1', 'new');
    selected = { kind: 'personal' };
    mockResourceRuntimes.length = 0;
    await editor.dispatchAutomationAction(
      { type: 'automation.list', includeRuns: false },
      { requestId: 'a-1' },
    );
    expect(mockResourceRuntimes).toEqual([
      expect.objectContaining({ pinnedCallerOwner: ORG_A }),
    ]);
  });

  it("a turn's new draft is saved for the turn's owner", async () => {
    mainWindowLease((call) =>
      call.toolName === 'ui.pipeline_editor.prepare_save'
        ? {
            ...saveReply('snap-new'),
            snapshot: {
              id: 'snap-new',
              target: {},
              pipeline: draft,
            },
          }
        : { ok: true, originChatId: call.input.originChatId },
    );
    mockSaveArgs.length = 0;
    mockInstruction.mockResolvedValue(definition(1));
    const editor = await turnRuntime(PIPELINE_EDITOR_WORKTREE_ID);
    await editor.dispatchEditorAction({ type: 'pipeline.save' }, 'n-1');
    expect(mockSaveArgs[0]?.[3]).toBe(
      'org:3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
    );
  });

  it("a save waiting on the window keeps its own turn's owner when the next turn is bound", async () => {
    const pending: InterfaceToolCall[] = [];
    const lease = mainWindowLease((call) => {
      if (call.toolName === 'ui.pipeline_editor.prepare_save') {
        pending.push(call);
        return null;
      }
      return { ok: true, originChatId: call.input.originChatId };
    });
    mockSaveArgs.length = 0;
    mockInstruction.mockResolvedValue(definition(1));
    const chat = chatIn(PIPELINE_EDITOR_WORKTREE_ID);
    const editor = await turnRuntime(PIPELINE_EDITOR_WORKTREE_ID);
    const saved = editor.dispatchEditorAction({ type: 'pipeline.save' }, 'p-1');
    for (let tick = 0; tick < 20 && pending.length === 0; tick += 1)
      await Promise.resolve();
    const prepare = pending[0];
    if (!prepare) throw new Error('prepare_save never sent');
    // The chat's next turn starts under Personal while the save waits.
    selected = { kind: 'personal' };
    await bindPipelineEditorTurn(chat, 'turn-2', 'new');
    lease.registry.reply('main-1', prepare.callId, {
      requestId: prepare.callId,
      ...saveReply('snap-wait'),
      snapshot: { id: 'snap-wait', target: {}, pipeline: draft },
    });
    await saved;
    expect(mockSaveArgs[0]?.[3]).toBe(
      'org:3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
    );
  });

  it("a turn's requests name its owner only while owners can be selected", async () => {
    const lease = mainWindowLease((call) => ({
      ok: true,
      originChatId: call.input.originChatId,
    }));
    const editor = await turnRuntime(PIPELINE_EDITOR_WORKTREE_ID);
    try {
      mockContextsEnabled = true;
      await editor.requestEditorState('o-1');
      mockContextsEnabled = false;
      await editor.requestEditorState('o-2');
    } finally {
      mockContextsEnabled = false;
    }
    expect(lease.calls.map((call) => call.input.originOwner)).toEqual([
      'org:3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
      undefined,
    ]);
  });

  it('a turn already running keeps its own owner when a newer send binds the chat', async () => {
    const lease = mainWindowLease((call) => ({
      ok: true,
      originChatId: call.input.originChatId,
    }));
    const chat = chatIn(PIPELINE_EDITOR_WORKTREE_ID);
    let running: string | undefined;
    // A runtime that reads the turn the provider is running, as dispatch's.
    const editor = createPipelineEditorToolRuntime(
      {
        getMainWindow: (): null => null,
        readTurnUserMessageId: () => runningTurn,
      },
      {
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: PIPELINE_EDITOR_WORKTREE_ID,
        chatId: CHAT_ID,
        providerType: 'claude',
        getTurn: () => runningPipelineEditorTurn(chat, running),
      },
    );
    // An automatic retry under org A reaches the provider.
    await bindPipelineEditorTurn(chat, 'failed', 'new');
    await bindPipelineEditorTurn(chat, 'retry', 'retry');
    running = 'retry';
    // A manual send under Personal binds the chat while the retry runs.
    selected = { kind: 'personal' };
    await bindPipelineEditorTurn(chat, 'manual', 'new');
    // The retry's tools still act for org A, so they are refused now.
    await expect(editor.requestEditorState('m-1')).resolves.toMatchObject({
      ok: false,
    });
    expect(lease.calls).toHaveLength(0);
    // Once the provider runs the manual send, its tools act for Personal.
    running = 'manual';
    await expect(editor.requestEditorState('m-2')).resolves.toMatchObject({
      ok: true,
    });
    expect(lease.calls).toHaveLength(1);
  });
});
