/** @jest-environment jsdom */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  Pipeline,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';

jest.mock('@/hooks/useShareAccess', () => ({
  useShareAccess: (): object => ({
    requestShare: (): undefined => undefined,
    shareGateModal: null,
  }),
}));
jest.mock('../../../hooks/useCurrentUiStateReporter', () => ({
  useCurrentUiStateReporter: (): undefined => undefined,
}));
jest.mock('../SharePipelineModal', () => ({
  SharePipelineModal: (): null => null,
}));
jest.mock('@/lib/navigation/settings-destinations', () => ({
  openCloudAccountSettings: (): undefined => undefined,
}));
jest.mock('@/client/interface-tools-client', () => ({
  contributeInterfaceTools: (): (() => void) => (): undefined => undefined,
}));

import {
  usePipelineEditorSession,
  type PipelineEditorSession,
} from '../usePipelineEditorSession';
import {
  usePipelineEditorBridgeStore,
  type PipelineEditorPageController,
} from '../../../stores/pipelineEditorBridgeStore';
import { useWorkspaceContextStore } from '../../../stores/workspaceContextStore';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  type PipelineEditorRow,
  type WorkspaceContext,
} from '@canopy/desktop-shared/types';
import { PipelineEditorRuntimeBridge } from '../PipelineEditorRuntimeBridge';
import {
  LIBRARY_ASSISTANT_ITEM_KEY,
  pipelineAssistantTarget,
  shownWorkflowScopeIdForItem,
  usePipelineAssistantScopeStore,
  workflowEditAssistantItemKey,
} from '../pipelineAssistantScope';
import { openPipelineAssistantChat } from '../pipelineAssistantConversation';
import {
  resolveWorkflowChatLocatorForEditTarget,
  workflowChatLocatorForEditTarget,
} from '../workflowChatLocator';
import {
  consumePipelineAssistantNewChatRequest,
  requestPipelineAssistantNewChat,
} from '../../../lib/pipelineAssistantEvents';
import { workflowEditKey } from '../../../lib/workflows/edit-target';
import { useNavigationStore } from '../../../stores/navigationStore';
import { useChatStore } from '../../../stores/chatStore';
import { shouldArchiveChatTargetOnClose } from '../../../stores/chat/surface';
import type {
  PipelineEditorRendererToolRequest,
  PipelineEditorRendererToolResponse,
} from '@canopy/desktop-shared/types';
import type { UnsavedChangesSaveResult } from '@canopy/ui-app/workflows';
import {
  requestOpenPipelineSave,
  type PipelineHostSaveResult,
  type PipelineSaveCommandResult,
} from '../pipeline-save-command';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const pipelineNamed = (name: string): Pipeline => ({
  name,
  on: 'dispatch',
  jobs: { build: { steps: [{ run: `echo ${name}` }] } },
});
const savedInfo: PipelineInfo = {
  id: 'pipe-1',
  name: 'Agent draft',
  filename: 'pipe-1.yaml',
  description: '',
  icon: '',
  createdAt: '',
  updatedAt: '',
  triggerTypes: ['dispatch'],
  stepCount: 1,
  revision: 1,
  source: 'user',
  readonly: false,
};

// The edit view's item key for the harness's draft.
const DRAFT_ITEM_KEY = 'edit:draft-1';

let session: PipelineEditorSession | null = null;
// A host's Save for the pipeline.save command (the Workflow page's), when set.
let hostSave:
  | ((agentPipelineId?: string) => Promise<PipelineHostSaveResult>)
  | undefined;
function Harness(): JSX.Element {
  session = usePipelineEditorSession(
    { pipelineId: null, draftKey: 'draft-1' },
    {
      bindShortcuts: false,
      ...(hostSave ? { saveCommand: hostSave } : {}),
      // Bound to the scope its own assistant shows, as the edit view binds it.
      getWorkflowScopeId: (): string | undefined =>
        shownWorkflowScopeIdForItem(DRAFT_ITEM_KEY),
    },
  );
  return <>{session.saveImpactDialog}</>;
}

const current = (): PipelineEditorSession => {
  if (!session) throw new Error('not rendered');
  return session;
};

describe('Pipeline Editor agent saves (CAN-5822 review fixes)', () => {
  let root: Root;
  const save = jest.fn<Promise<unknown>, [unknown]>();

  beforeEach(() => {
    Object.defineProperty(window, 'pipelines', {
      configurable: true,
      value: { save },
    });
    root = createRoot(document.createElement('div'));
    act(() => {
      root.render(<Harness />);
    });
  });
  afterEach(() => {
    act(() => root.unmount());
    session = null;
    save.mockReset();
  });

  it('a held agent save refuses every overlapping save until it is released', async () => {
    // Same tick, same render: the race where two saves of a new draft both
    // reached core and created two pipelines.
    const editor = current().editor;
    let release: (() => void) | null = null;
    await act(async () => {
      release = editor.holdSave();
      expect(editor.holdSave()).toBeNull();
      expect(await editor.save(pipelineNamed('x'))).toBeNull();
    });
    expect(release).not.toBeNull();
    expect(save).not.toHaveBeenCalled();
    act(() => release?.());
    let again: (() => void) | null = null;
    act(() => {
      again = current().editor.holdSave();
    });
    expect(again).not.toBeNull();
    act(() => again?.());
  });

  it('CAN-8244 phase 01g2: the editor is bound to the scope its own assistant shows, and to no other', () => {
    const controller = usePipelineEditorBridgeStore.getState().editorController;
    if (!controller?.getWorkflowScopeId) throw new Error('no scope binding');
    const DRAFT_SCOPE = 'wf-2c3d4e5f-6071-4829-8a3b-4c5d6e7f8091';
    const LIBRARY_SCOPE = 'wf-3d4e5f60-7182-493a-8b4c-5d6e7f809102';
    try {
      // Nothing resolved yet: bound to no scope.
      expect(controller.getWorkflowScopeId()).toBeUndefined();
      // The assistant shows another item's scope (the Library's).
      usePipelineAssistantScopeStore
        .getState()
        .setScope(LIBRARY_SCOPE, LIBRARY_ASSISTANT_ITEM_KEY);
      expect(controller.getWorkflowScopeId()).toBeUndefined();
      // It shows this draft's own scope.
      usePipelineAssistantScopeStore
        .getState()
        .setScope(DRAFT_SCOPE, DRAFT_ITEM_KEY);
      expect(controller.getWorkflowScopeId()).toBe(DRAFT_SCOPE);
      // Re-resolving (an owner switch) unbinds it until the new one shows.
      usePipelineAssistantScopeStore.getState().setScope(null, null);
      expect(controller.getWorkflowScopeId()).toBeUndefined();
    } finally {
      usePipelineAssistantScopeStore.getState().setScope(null, null);
    }
  });

  it('a save adopted while the draft is dirty becomes what Discard restores', () => {
    const controller = usePipelineEditorBridgeStore.getState().editorController;
    if (!controller) throw new Error('no editor controller');
    const agentDraft = pipelineNamed('Agent draft');
    act(() => {
      current().editor.replaceEntirePipeline(agentDraft);
    });
    // The user keeps editing while core saves the agent's draft.
    act(() => {
      current().editor.replaceEntirePipeline(pipelineNamed('User edit'));
    });
    act(() => {
      controller.adoptSaved(agentDraft, savedInfo);
    });
    expect(current().editor.pipeline?.name).toBe('User edit');
    expect(current().editor.isDirty).toBe(true);
    expect(current().editor.pipelineInfo?.revision).toBe(1);
    act(() => {
      current().discard();
    });
    expect(current().editor.pipeline).toEqual(agentDraft);
    expect(current().editor.isDirty).toBe(false);
  });

  it('only the editor that handed over the draft adopts its save', async () => {
    let deliver: (request: PipelineEditorRendererToolRequest) => void = () =>
      undefined;
    const replies: PipelineEditorRendererToolResponse[] = [];
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        pipelineEditor: {
          onToolRequest: (
            listener: (request: PipelineEditorRendererToolRequest) => void,
          ): (() => void) => {
            deliver = listener;
            return (): undefined => undefined;
          },
          completeToolRequest: (
            response: PipelineEditorRendererToolResponse,
          ): Promise<void> => {
            replies.push(response);
            return Promise.resolve();
          },
        },
      },
    });
    const renderEditor = (editorKey: string): void => {
      act(() => {
        root.render(
          <>
            <PipelineEditorRuntimeBridge />
            <Harness key={editorKey} />
          </>,
        );
      });
    };
    const send = async (
      request: PipelineEditorRendererToolRequest,
    ): Promise<PipelineEditorRendererToolResponse | undefined> => {
      const before = replies.length;
      await act(async () => {
        deliver(request);
        for (let tick = 0; tick < 20 && replies.length === before; tick += 1)
          await Promise.resolve();
      });
      return replies.at(-1);
    };
    const prepareAndAdopt = async (
      reopen: boolean,
      requestId: string,
    ): Promise<void> => {
      const prepared = await send({ kind: 'prepare_save', requestId });
      const snapshotId = prepared?.snapshot?.id;
      if (!snapshotId) throw new Error('no snapshot');
      // The editor is closed and the same new draft opened again while
      // core saves.
      if (reopen) renderEditor(`${requestId}-reopened`);
      await send({
        kind: 'adopt_saved',
        requestId: `${requestId}-adopt`,
        snapshotId,
        saved: { kind: 'stored', info: savedInfo },
      });
    };

    renderEditor('first');
    await prepareAndAdopt(true, 'reopened');
    expect(current().editor.pipelineInfo).toBeNull();
    await prepareAndAdopt(false, 'same');
    expect(current().editor.pipelineInfo?.id).toBe('pipe-1');
  });

  it("CAN-8244 phase 01f3: a workflow chat's tools act only on the editor bound to its workflow", async () => {
    const SCOPE = 'wf-2b3c4d5e-6f70-4812-93a4-b5c6d7e8f901';
    let deliver: (request: PipelineEditorRendererToolRequest) => void = () =>
      undefined;
    const replies: PipelineEditorRendererToolResponse[] = [];
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        pipelineEditor: {
          onToolRequest: (
            listener: (request: PipelineEditorRendererToolRequest) => void,
          ): (() => void) => {
            deliver = listener;
            return (): undefined => undefined;
          },
          completeToolRequest: (
            response: PipelineEditorRendererToolResponse,
          ): Promise<void> => {
            replies.push(response);
            return Promise.resolve();
          },
        },
      },
    });
    act(() => {
      root.render(
        <>
          <PipelineEditorRuntimeBridge />
          <Harness />
        </>,
      );
    });
    act(() => {
      current().editor.replaceEntirePipeline(pipelineNamed('Org A draft'));
    });
    // The reply to this request; failing when none arrives, so a refusal is
    // never another request's.
    const send = async (
      request: PipelineEditorRendererToolRequest,
    ): Promise<PipelineEditorRendererToolResponse> => {
      const replyTo = (): PipelineEditorRendererToolResponse | undefined =>
        replies.find((reply) => reply.requestId === request.requestId);
      await act(async () => {
        deliver(request);
        for (let tick = 0; tick < 50 && !replyTo(); tick += 1)
          await Promise.resolve();
      });
      const reply = replyTo();
      if (!reply) throw new Error(`no reply to ${request.requestId}`);
      return reply;
    };

    // The shared editor chat's request names no scope and is served.
    await expect(
      send({ kind: 'get_current', requestId: 'shared' }),
    ).resolves.toMatchObject({ ok: true });
    // A workflow chat's request is refused by an editor bound to no
    // workflow, or to another one: it neither reads nor changes the draft.
    for (const bound of [
      undefined,
      'wf-9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a',
    ]) {
      const controller =
        usePipelineEditorBridgeStore.getState().editorController;
      if (!controller) throw new Error('no editor controller');
      act(() => {
        usePipelineEditorBridgeStore.setState({
          editorController: {
            ...controller,
            getWorkflowScopeId: (): string | undefined => bound,
          },
        });
      });
      const read = await send({
        kind: 'get_current',
        requestId: `read-${bound ?? 'unbound'}`,
        originScopeId: SCOPE,
      });
      expect(read).toMatchObject({ ok: false });
      expect(read.pipelineYaml).toBeUndefined();
      const wrote = await send({
        kind: 'set_yaml',
        requestId: `write-${bound ?? 'unbound'}`,
        originScopeId: SCOPE,
        yaml: 'name: Overwritten\non: dispatch\njobs: {}\n',
      });
      expect(wrote).toMatchObject({ ok: false });
      expect(current().editor.pipeline?.name).toBe('Org A draft');
      const prepared = await send({
        kind: 'prepare_save',
        requestId: `save-${bound ?? 'unbound'}`,
        originScopeId: SCOPE,
      });
      expect(prepared).toMatchObject({ ok: false });
      expect(prepared.snapshot).toBeUndefined();
    }
    // It neither opens nor creates another workflow, nor leaves an editor
    // bound to another one.
    for (const request of [
      {
        kind: 'open' as const,
        requestId: 'open-other',
        locator: { pipelineId: 'other' },
      },
      { kind: 'create' as const, requestId: 'create-other' },
      { kind: 'to_list' as const, requestId: 'leave-other' },
    ])
      await expect(
        send({ ...request, originScopeId: SCOPE }),
      ).resolves.toMatchObject({ ok: false });
    // Bound to the chat's own workflow, it acts.
    const controller = usePipelineEditorBridgeStore.getState().editorController;
    if (!controller) throw new Error('no editor controller');
    act(() => {
      usePipelineEditorBridgeStore.setState({
        editorController: {
          ...controller,
          getWorkflowScopeId: (): string => SCOPE,
        },
      });
    });
    const own = await send({
      kind: 'get_current',
      requestId: 'own',
      originScopeId: SCOPE,
    });
    expect(own).toMatchObject({ ok: true });
    expect(own.pipelineYaml).toContain('Org A draft');
  });

  it("CAN-8244 phase 01f3: a turn's tools act only while its owner is the one this window shows", async () => {
    const ORG_A = 'org:3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718';
    let deliver: (request: PipelineEditorRendererToolRequest) => void = () =>
      undefined;
    const replies: PipelineEditorRendererToolResponse[] = [];
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        pipelineEditor: {
          onToolRequest: (
            listener: (request: PipelineEditorRendererToolRequest) => void,
          ): (() => void) => {
            deliver = listener;
            return (): undefined => undefined;
          },
          completeToolRequest: (
            response: PipelineEditorRendererToolResponse,
          ): Promise<void> => {
            replies.push(response);
            return Promise.resolve();
          },
        },
      },
    });
    const navigated: string[] = [];
    const pageController: PipelineEditorPageController = {
      openEditor: (): Promise<boolean> => {
        navigated.push('open');
        return Promise.resolve(true);
      },
      openNewDraft: (): Promise<null> => {
        navigated.push('create');
        return Promise.resolve(null);
      },
      goToList: (): Promise<boolean> => {
        navigated.push('to_list');
        return Promise.resolve(true);
      },
      getPipelineRows: (): PipelineEditorRow[] => [
        {
          pipelineId: 'org-a-pipe',
          name: 'Org A pipe',
          source: 'user',
          readonly: false,
        },
      ],
    };
    act(() => {
      root.render(
        <>
          <PipelineEditorRuntimeBridge />
          <Harness />
        </>,
      );
    });
    act(() => {
      current().editor.replaceEntirePipeline(pipelineNamed('Org A draft'));
      usePipelineEditorBridgeStore.setState({ pageController });
    });
    const send = async (
      request: PipelineEditorRendererToolRequest,
    ): Promise<PipelineEditorRendererToolResponse> => {
      const replyTo = (): PipelineEditorRendererToolResponse | undefined =>
        replies.find((reply) => reply.requestId === request.requestId);
      await act(async () => {
        deliver(request);
        for (let tick = 0; tick < 50 && !replyTo(); tick += 1)
          await Promise.resolve();
      });
      const reply = replyTo();
      if (!reply) throw new Error(`no reply to ${request.requestId}`);
      return reply;
    };
    const select = (context: WorkspaceContext): void => {
      act(() => {
        useWorkspaceContextStore.setState((current) => ({
          state: { ...current.state, context },
        }));
      });
    };

    // Personal is shown: an org A turn's tools neither snapshot, change nor
    // list anything.
    select({ kind: 'personal' });
    const prepared = await send({
      kind: 'prepare_save',
      requestId: 'save-personal',
      originOwner: ORG_A,
    });
    expect(prepared).toMatchObject({ ok: false });
    expect(prepared.snapshot).toBeUndefined();
    await expect(
      send({
        kind: 'set_yaml',
        requestId: 'write-personal',
        originOwner: ORG_A,
        yaml: 'name: Overwritten\non: dispatch\njobs: {}\n',
      }),
    ).resolves.toMatchObject({ ok: false });
    expect(current().editor.pipeline?.name).toBe('Org A draft');
    const listed = await send({
      kind: 'list',
      requestId: 'list-personal',
      originOwner: ORG_A,
    });
    expect(listed).toMatchObject({ ok: false });
    expect(listed.pipelines).toBeUndefined();
    // Refused before the Library page is even waited for.
    act(() => {
      usePipelineEditorBridgeStore.setState({ pageController: null });
    });
    await expect(
      send({ kind: 'list', requestId: 'list-no-page', originOwner: ORG_A }),
    ).resolves.toMatchObject({ ok: false });
    act(() => {
      usePipelineEditorBridgeStore.setState({ pageController });
    });
    // Nor open, create or leave an editor.
    for (const request of [
      {
        kind: 'open' as const,
        requestId: 'open-personal',
        locator: { pipelineId: 'org-a-pipe' },
      },
      { kind: 'create' as const, requestId: 'create-personal' },
      { kind: 'to_list' as const, requestId: 'list-view-personal' },
    ])
      await expect(
        send({ ...request, originOwner: ORG_A }),
      ).resolves.toMatchObject({ ok: false });
    expect(navigated).toEqual([]);
    // Org A shown: the turn's tools act.
    select({
      kind: 'organization',
      organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
    });
    // A save handed over under org A and reported back after Personal came
    // into view is not adopted by the editor Personal now sees.
    const handed = await send({
      kind: 'prepare_save',
      requestId: 'save-org-a',
      originOwner: ORG_A,
    });
    const snapshotId = handed.snapshot?.id;
    if (!snapshotId) throw new Error('no snapshot');
    select({ kind: 'personal' });
    await send({
      kind: 'adopt_saved',
      requestId: 'adopt-org-a',
      originOwner: ORG_A,
      snapshotId,
      saved: { kind: 'stored', info: savedInfo },
    });
    expect(current().editor.pipelineInfo).toBeNull();
    select({
      kind: 'organization',
      organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
    });
    await expect(
      send({
        kind: 'get_current',
        requestId: 'read-org-a',
        originOwner: ORG_A,
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      send({
        kind: 'to_list',
        requestId: 'list-view-org-a',
        originOwner: ORG_A,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(navigated).toEqual(['to_list']);
    await expect(
      send({ kind: 'list', requestId: 'list-org-a', originOwner: ORG_A }),
    ).resolves.toMatchObject({
      ok: true,
      pipelines: [{ pipelineId: 'org-a-pipe' }],
    });
  });

  describe("an agent's save command marks only the save it starts (CAN-7409)", () => {
    const stored = { success: true, data: savedInfo };
    const flush = async (): Promise<void> => {
      for (let tick = 0; tick < 5; tick += 1)
        await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const edit = (name: string): void => {
      act(() => {
        current().editor.replaceEntirePipeline(pipelineNamed(name));
      });
    };
    // The pipeline.save command as the dispatcher sends it; `told` resolves
    // with what the agent is told (CAN-8148).
    const command = async (): Promise<{
      told: Promise<PipelineSaveCommandResult>;
    }> => {
      let told: Promise<PipelineSaveCommandResult> | null = null;
      await act(async () => {
        told = requestOpenPipelineSave();
        await flush();
      });
      if (!told) throw new Error('no command');
      return { told };
    };
    const personSave = async (): Promise<void> => {
      await act(async () => {
        await current().save();
        await flush();
      });
    };
    const payload = (call: number): unknown => save.mock.calls[call]?.[0];
    const marked = (call: number): unknown => {
      const sent = payload(call);
      return typeof sent === 'object' && sent !== null
        ? Reflect.get(sent, 'agentRequestedSave')
        : undefined;
    };
    const deferred = (): {
      promise: Promise<unknown>;
      resolve: (value: unknown) => void;
    } => {
      let resolve: (value: unknown) => void = () => undefined;
      const promise = new Promise<unknown>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    // Every case starts from a stored workflow, so the marker's id holds.
    const storeFirst = async (): Promise<void> => {
      save.mockResolvedValueOnce(stored);
      edit('stored');
      await personSave();
      expect(save).toHaveBeenCalledTimes(1);
      expect(current().editor.pipelineInfo?.id).toBe('pipe-1');
    };
    const rerender = (): void => {
      act(() => root.render(<Harness />));
    };
    afterEach(() => {
      hostSave = undefined;
    });

    it("a host that refuses the agent's save leaves the person's next save the person's", async () => {
      await storeFirst();
      const refuse = jest.fn(
        (): Promise<UnsavedChangesSaveResult> =>
          Promise.resolve({ ok: false, message: 'Choose who sends' }),
      );
      hostSave = refuse;
      rerender();
      edit('agent edit');
      // CAN-8148: told the host's own reason.
      await expect((await command()).told).resolves.toMatchObject({
        ok: false,
        result: { status: 'refused', reason: 'Choose who sends' },
        error: { code: 'validation_failed' },
      });
      expect(refuse).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledTimes(1);
      save.mockResolvedValueOnce(stored);
      await personSave();
      expect(save).toHaveBeenCalledTimes(2);
      expect(marked(1)).toBeUndefined();
    });

    it("a Raw YAML error that stops the agent's save leaves the person's next save the person's", async () => {
      await storeFirst();
      act(() => current().setMainView('raw'));
      const valid = current().rawYamlText;
      act(() => current().setRawYamlText('jobs: ['));
      const { told } = await command();
      expect(current().rawYamlError).not.toBeNull();
      await expect(told).resolves.toMatchObject({
        ok: false,
        result: { status: 'refused', reason: current().rawYamlError },
      });
      expect(save).toHaveBeenCalledTimes(1);
      act(() => current().setRawYamlText(valid.replace('stored', 'fixed')));
      save.mockResolvedValueOnce(stored);
      await personSave();
      expect(save).toHaveBeenCalledTimes(2);
      expect(marked(1)).toBeUndefined();
    });

    it('a command that joins a save already sent leaves no mark behind', async () => {
      await storeFirst();
      edit('person edit');
      const first = deferred();
      save.mockReturnValueOnce(first.promise);
      let personDone: Promise<UnsavedChangesSaveResult> | null = null;
      act(() => {
        personDone = current().save();
      });
      await command();
      expect(save).toHaveBeenCalledTimes(2);
      expect(marked(1)).toBeUndefined();
      await act(async () => {
        first.resolve(stored);
        await personDone;
        await flush();
      });
      edit('person edit 2');
      save.mockResolvedValueOnce(stored);
      await personSave();
      expect(save).toHaveBeenCalledTimes(3);
      expect(marked(2)).toBeUndefined();
    });

    const needsConfirmation = {
      success: false,
      error: 'Saving stops the schedule Nightly.',
      scheduleRefusal: 'needs_confirmation',
      stoppingScheduleIds: ['s1'],
    };
    const answerScheduleStop = async (confirm: boolean): Promise<void> => {
      const dialog = document.querySelector(
        '[data-testid="workflow-schedule-stop-dialog"]',
      );
      expect(dialog).not.toBeNull();
      const button = document.querySelector<HTMLElement>(
        confirm
          ? '[data-testid="workflow-schedule-stop-confirm"]'
          : '[data-testid="confirm-dialog-cancel"]',
      );
      if (!button) throw new Error('no dialog button');
      await act(async () => {
        button.click();
        await flush();
      });
    };

    it("a confirmed schedule stop retries as the agent, and the next save is the person's", async () => {
      await storeFirst();
      edit('agent edit');
      save.mockResolvedValueOnce(needsConfirmation);
      save.mockResolvedValueOnce(stored);
      // CAN-8148: told it waits for the person, not that it saved.
      await expect((await command()).told).resolves.toMatchObject({
        ok: false,
        result: { status: 'awaiting_confirmation' },
        error: { code: 'in_progress' },
      });
      expect(save).toHaveBeenCalledTimes(2);
      expect(marked(1)).toBe(true);
      // A command while the confirmation is open starts no second save.
      await expect((await command()).told).resolves.toMatchObject({
        result: { status: 'awaiting_confirmation' },
      });
      expect(save).toHaveBeenCalledTimes(2);
      await answerScheduleStop(true);
      expect(save).toHaveBeenCalledTimes(3);
      expect(marked(2)).toBe(true);
      expect(payload(2)).toMatchObject({
        confirmAgentSchedulesStop: ['s1'],
      });
      edit('person edit');
      save.mockResolvedValueOnce(stored);
      await personSave();
      expect(save).toHaveBeenCalledTimes(4);
      expect(marked(3)).toBeUndefined();
    });

    it("a declined schedule stop leaves the person's next save the person's", async () => {
      await storeFirst();
      edit('agent edit');
      save.mockResolvedValueOnce(needsConfirmation);
      await command();
      expect(marked(1)).toBe(true);
      await answerScheduleStop(false);
      expect(save).toHaveBeenCalledTimes(2);
      save.mockResolvedValueOnce(stored);
      await personSave();
      expect(save).toHaveBeenCalledTimes(3);
      expect(marked(2)).toBeUndefined();
    });

    it('CAN-8148: told whether it saved changes, and with no workflow open that nothing was sent', async () => {
      await storeFirst();
      edit('agent edit');
      save.mockResolvedValueOnce(stored);
      await expect((await command()).told).resolves.toMatchObject({
        ok: true,
        result: { status: 'saved', changes: true },
      });
      expect(save).toHaveBeenCalledTimes(2);
      save.mockResolvedValueOnce(stored);
      await expect((await command()).told).resolves.toMatchObject({
        ok: true,
        result: { status: 'saved', changes: false },
      });
      edit('refused edit');
      save.mockResolvedValueOnce({
        success: false,
        error: 'Someone else changed this workflow.',
      });
      await expect((await command()).told).resolves.toMatchObject({
        ok: false,
        result: {
          status: 'refused',
          reason:
            'The workflow could not be saved. Someone else changed this workflow.',
        },
      });
      act(() => root.render(<></>));
      const calls = save.mock.calls.length;
      await expect((await command()).told).resolves.toMatchObject({
        ok: false,
        result: { status: 'no_open_workflow' },
        error: { code: 'not_found' },
      });
      expect(save).toHaveBeenCalledTimes(calls);
    });

    it('CAN-8148: told the definition saved when only its "Send as" accounts failed after it', async () => {
      await storeFirst();
      // The Workflow page's Save: the definition when it has changes, then
      // its send steps' accounts, which fail here.
      const sendAsFailed = "Couldn't save which accounts the send steps use.";
      const sendAs = jest.fn();
      hostSave = async (agentPipelineId): Promise<PipelineHostSaveResult> => {
        const dirty = current().isDirty;
        if (dirty) {
          const definition = await current().save({ agentPipelineId });
          if (!definition.ok) return definition;
        }
        sendAs();
        return dirty
          ? { ok: false, message: sendAsFailed, definitionSaved: true }
          : { ok: false, message: sendAsFailed };
      };
      rerender();
      edit('agent edit');
      save.mockResolvedValueOnce(stored);
      await expect((await command()).told).resolves.toMatchObject({
        ok: false,
        result: {
          status: 'partially_saved',
          changes: true,
          reason: sendAsFailed,
        },
        error: { code: 'execution_failed', retryable: false },
      });
      expect(save).toHaveBeenCalledTimes(2);
      expect(sendAs).toHaveBeenCalledTimes(1);
      // Nothing left to store, so the same failure stored nothing.
      await expect((await command()).told).resolves.toMatchObject({
        ok: false,
        result: { status: 'refused', reason: sendAsFailed },
        error: { code: 'validation_failed' },
      });
      expect(save).toHaveBeenCalledTimes(2);
      expect(sendAs).toHaveBeenCalledTimes(2);
    });

    it('CAN-8148: a "Send as" choice the save wrote counts as a change, even with the definition saved', async () => {
      await storeFirst();
      // The Workflow page's Save: the definition when it has changes, then
      // the "Send as" choices the person changed, if any.
      let sendAsDraft = false;
      hostSave = async (agentPipelineId): Promise<PipelineHostSaveResult> => {
        const dirty = current().isDirty;
        if (dirty) {
          const definition = await current().save({ agentPipelineId });
          if (!definition.ok) return definition;
        }
        const written = sendAsDraft;
        sendAsDraft = false;
        return { ok: true, changes: dirty || written };
      };
      rerender();
      // Only a "Send as" choice changed.
      sendAsDraft = true;
      const onlySendAs = await (await command()).told;
      expect(onlySendAs).toMatchObject({
        ok: true,
        result: { status: 'saved', changes: true },
      });
      expect(JSON.stringify(onlySendAs)).not.toContain('nothing new');
      expect(save).toHaveBeenCalledTimes(1);
      // The definition and a "Send as" choice.
      edit('agent edit');
      sendAsDraft = true;
      save.mockResolvedValueOnce(stored);
      await expect((await command()).told).resolves.toMatchObject({
        ok: true,
        result: { status: 'saved', changes: true },
      });
      expect(save).toHaveBeenCalledTimes(2);
      // Nothing changed.
      await expect((await command()).told).resolves.toMatchObject({
        ok: true,
        result: { status: 'saved', changes: false },
      });
      expect(save).toHaveBeenCalledTimes(2);
    });

    it("a second command keeps its mark when the first command's save ends first", async () => {
      await storeFirst();
      const gates: Array<() => void> = [];
      hostSave = (agentPipelineId): Promise<UnsavedChangesSaveResult> =>
        new Promise<void>((open) => {
          gates.push(open);
        }).then(() => current().save({ agentPipelineId }));
      rerender();
      edit('agent edit');
      const first = deferred();
      save.mockReturnValueOnce(first.promise);
      await command();
      await act(async () => {
        gates[0]?.();
        await flush();
      });
      expect(save).toHaveBeenCalledTimes(2);
      expect(marked(1)).toBe(true);
      // The second command arrives after the first save was sent.
      await command();
      await act(async () => {
        first.resolve(stored);
        await flush();
      });
      edit('agent edit 2');
      save.mockResolvedValueOnce(stored);
      await act(async () => {
        gates[1]?.();
        await flush();
      });
      expect(save).toHaveBeenCalledTimes(3);
      expect(marked(2)).toBe(true);
      edit('person edit');
      save.mockResolvedValueOnce(stored);
      await personSave();
      expect(save).toHaveBeenCalledTimes(4);
      expect(marked(3)).toBeUndefined();
    });
  });
});

// CAN-8244 phase 01g2 review fixes: the assistant's scope follows the shown
// item, whatever opened it.
describe('workflow assistant scopes (phase 01g2)', () => {
  const SCOPE_A = 'wf-4e5f6071-8293-4a4b-8c5d-6e7f80910213';
  const itemA = {
    kind: 'pipeline' as const,
    pipelineId: 'pipe-a',
    source: 'user' as const,
  };
  const itemB = {
    kind: 'pipeline' as const,
    pipelineId: 'pipe-b',
    source: 'user' as const,
  };
  afterEach(() => {
    usePipelineAssistantScopeStore.getState().setScope(null, null);
    consumePipelineAssistantNewChatRequest();
    useNavigationStore.setState({ workflowEdit: undefined });
  });

  it("leaves another item's new-chat request pending while the previous item's scope shows", () => {
    const ensureWorktreeHasChatTab = jest.fn(() => Promise.resolve());
    const createTab = jest.fn();
    useChatStore.setState({ ensureWorktreeHasChatTab, createTab } as never);
    usePipelineAssistantScopeStore
      .getState()
      .setScope(SCOPE_A, workflowEditAssistantItemKey(itemA));
    // Workflow B opens while the edit view still holds A's scope.
    useNavigationStore.setState({ workflowEdit: itemB });
    requestPipelineAssistantNewChat(workflowEditKey(itemB));
    openPipelineAssistantChat(true, pipelineAssistantTarget(SCOPE_A));
    expect(createTab).not.toHaveBeenCalled();
    // B's own scope takes it once it shows.
    const SCOPE_B = 'wf-5f607182-93a4-4b5c-8d6e-7f8091021324';
    usePipelineAssistantScopeStore
      .getState()
      .setScope(SCOPE_B, workflowEditAssistantItemKey(itemB));
    openPipelineAssistantChat(true, pipelineAssistantTarget(SCOPE_B));
    expect(createTab).toHaveBeenCalledWith(
      expect.objectContaining({ worktreeId: SCOPE_B }),
    );
  });

  it('resolves each edit item to the locator its document loads by', async () => {
    const get = jest.fn((request: unknown) =>
      Promise.resolve({
        success: true,
        data: {
          content: pipelineNamed('Bundled'),
          info: {
            ...savedInfo,
            id: String(request),
            source: 'bundled',
            readonly: true,
          },
        },
      }),
    );
    Object.defineProperty(window, 'pipelines', {
      configurable: true,
      value: { get },
    });
    // A bare id (an artifact or run link) takes its stored source.
    await expect(
      resolveWorkflowChatLocatorForEditTarget({
        kind: 'pipeline',
        pipelineId: 'code-review',
      }),
    ).resolves.toEqual({ kind: 'bundled', pipelineId: 'code-review' });
    // A known source needs no read.
    await expect(
      resolveWorkflowChatLocatorForEditTarget(itemA),
    ).resolves.toEqual({ kind: 'user', pipelineId: 'pipe-a' });
    expect(get).toHaveBeenCalledTimes(1);
    // A run's checkout with no file is not a project workflow.
    expect(
      workflowChatLocatorForEditTarget({
        kind: 'pipeline',
        pipelineId: 'pipe-a',
        source: 'user',
        cwd: '/repo',
      }),
    ).toEqual({ kind: 'user', pipelineId: 'pipe-a' });
    // A project workflow with its worktree, as the Library now opens it.
    expect(
      workflowChatLocatorForEditTarget({
        kind: 'pipeline',
        pipelineId: 'build',
        cwd: '/repo',
        filePath: '/repo/.canopy/pipelines/build.yml',
        worktree: { projectId: 'p-1', worktreeId: 'w-1' },
      }),
    ).toEqual({
      kind: 'project',
      projectId: 'p-1',
      worktreeId: 'w-1',
      relativePath: '.canopy/pipelines/build.yml',
    });
  });

  it("keys a project workflow by its path from the worktree root, so two repositories' workflows stay apart", async () => {
    const previousApi: unknown = Reflect.get(window, 'api');
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { getWorktreePath: (): Promise<string> => Promise.resolve('/wt') },
    });
    try {
      const inRepo = (repo: string): Promise<unknown> =>
        resolveWorkflowChatLocatorForEditTarget({
          kind: 'pipeline',
          pipelineId: 'build',
          cwd: `/wt/${repo}`,
          filePath: `/wt/${repo}/.canopy/pipelines/build.yml`,
          worktree: { projectId: 'p-1', worktreeId: 'w-1' },
        });
      await expect(inRepo('repo-a')).resolves.toEqual({
        kind: 'project',
        projectId: 'p-1',
        worktreeId: 'w-1',
        relativePath: 'repo-a/.canopy/pipelines/build.yml',
      });
      await expect(inRepo('repo-b')).resolves.toMatchObject({
        relativePath: 'repo-b/.canopy/pipelines/build.yml',
      });
      // An opener that names no worktree gets the selected one's scope for
      // a file inside it, and a file-keyed scope for one outside it.
      useChatStore.setState({
        selectedWorktree: { projectId: 'p-1', worktreeId: 'w-1' },
      } as never);
      const unnamed = (filePath: string): Promise<unknown> =>
        resolveWorkflowChatLocatorForEditTarget({
          kind: 'pipeline',
          pipelineId: 'build',
          cwd: '/wt/repo-a',
          filePath,
        });
      await expect(
        unnamed('/wt/repo-a/.canopy/pipelines/build.yml'),
      ).resolves.toMatchObject({
        kind: 'project',
        relativePath: 'repo-a/.canopy/pipelines/build.yml',
      });
      await expect(
        unnamed('/elsewhere/.canopy/pipelines/build.yml'),
      ).resolves.toMatchObject({ kind: 'draft' });
    } finally {
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: previousApi,
      });
    }
  });

  it('archives a closed workflow assistant chat, and discards only in the legacy scope', () => {
    expect(
      shouldArchiveChatTargetOnClose(PIPELINE_EDITOR_PROJECT_ID, SCOPE_A),
    ).toBe(true);
    expect(
      shouldArchiveChatTargetOnClose(
        PIPELINE_EDITOR_PROJECT_ID,
        PIPELINE_EDITOR_WORKTREE_ID,
      ),
    ).toBe(false);
  });
});
