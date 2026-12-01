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
import { usePipelineEditorBridgeStore } from '../../../stores/pipelineEditorBridgeStore';
import { PipelineEditorRuntimeBridge } from '../PipelineEditorRuntimeBridge';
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

let session: PipelineEditorSession | null = null;
// A host's Save for the pipeline.save command (the Workflow page's), when set.
let hostSave:
  | ((agentPipelineId?: string) => Promise<PipelineHostSaveResult>)
  | undefined;
function Harness(): JSX.Element {
  session = usePipelineEditorSession(
    { pipelineId: null, draftKey: 'draft-1' },
    { bindShortcuts: false, ...(hostSave ? { saveCommand: hostSave } : {}) },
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
