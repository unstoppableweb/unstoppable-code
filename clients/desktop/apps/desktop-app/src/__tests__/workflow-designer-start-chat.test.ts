import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSendAgentMessageInputs } from '@canopy/execution-engine/pipelines/host-send-agent-message';
import { runHostAction } from '@canopy/execution-engine/node/pipelines/executor/host-action-runner';
import {
  readStartChatMessageFromFile,
  readStartChatSetup,
  setStartChatLiteral,
  setStartChatRunIn,
  setStartChatTarget,
  setStartChatTask,
  startChatEditedInputs,
  startChatMoreInputs,
  startChatSettingsConflict,
  workflowSetupLayout,
  writeStartChatMessageHere,
  START_CHAT_REFUSALS,
  type StartChatEdit,
  type WorkflowStepInputs,
} from '@canopy/ui-app/workflows';

/** Inputs as the action reads them: every value a string. */
function asRun(inputs: WorkflowStepInputs): Record<string, string> {
  return Object.fromEntries(
    Object.entries(inputs).map(([key, value]) => [key, String(value)]),
  );
}

function inputsOf(edit: StartChatEdit): WorkflowStepInputs {
  if (!edit.ok) throw new Error(edit.reason);
  return edit.inputs;
}

function parses(inputs: WorkflowStepInputs): boolean {
  const parsed = parseSendAgentMessageInputs(asRun(inputs));
  if (!parsed.ok) throw new Error(parsed.message);
  return true;
}

const base: WorkflowStepInputs = {
  project_id: 'canopy',
  task_id: 'zebra',
  text: 'Summarize the run.',
};

describe('Workflow designer: Start chat Setup (CAN-7836 phase 04)', () => {
  it('draws the Start chat layout for send-agent-message', () => {
    expect(workflowSetupLayout('builtin/send-agent-message')).toBe(
      'start-chat',
    );
  });

  it('writes only each field’s own keys', () => {
    expect(inputsOf(setStartChatTask(base, 'otter'))).toEqual({
      ...base,
      task_id: 'otter',
    });
    expect(inputsOf(setStartChatTarget(base, 'bot', 'app_advisor'))).toEqual({
      bot_id: 'app_advisor',
      task_id: 'zebra',
      text: base.text,
    });
    expect(inputsOf(setStartChatLiteral(base, true))).toEqual({
      ...base,
      literal_text: 'true',
    });
    expect(
      inputsOf(setStartChatLiteral({ ...base, literal_text: 'true' }, false)),
    ).toEqual(base);
  });

  it('keeps a literal message’s text exactly as written', () => {
    const text = 'Keep ${{ inputs.raw }} as typed.\n';
    const inputs = inputsOf(setStartChatLiteral({ ...base, text }, true));
    expect(inputs.text).toBe(text);
    expect(parses(inputs)).toBe(true);
    expect(parseSendAgentMessageInputs(asRun(inputs))).toMatchObject({
      ok: true,
      value: { literalText: true, text: { kind: 'inline', text } },
    });
  });

  it('reads Run in, including the default for a step that names no chat', () => {
    expect(readStartChatSetup(base).runIn).toEqual({
      kind: 'default',
      reusesEmpty: false,
    });
    expect(
      readStartChatSetup({ ...base, replace_empty_chat: 'true' }).runIn,
    ).toEqual({ kind: 'default', reusesEmpty: true });
    expect(readStartChatSetup({ ...base, new_chat: 'true' }).runIn).toEqual({
      kind: 'new',
    });
    expect(readStartChatSetup({ ...base, chat_id: 'c1' }).runIn).toMatchObject({
      kind: 'existing',
    });
  });

  it('switches Run in both ways, writing exactly the coupled keys', () => {
    const existing = inputsOf(
      setStartChatRunIn(
        {
          ...base,
          new_chat: 'true',
          interface_mode: 'canopy',
          replace_empty_chat: 'true',
        },
        { kind: 'existing', chatId: 'c1' },
      ),
    );
    expect(existing).toEqual({ ...base, chat_id: 'c1' });
    expect(parses(existing)).toBe(true);
    const fresh = inputsOf(
      setStartChatRunIn({ ...existing, mode: 'steer' }, { kind: 'new' }),
    );
    expect(fresh).toEqual({ ...base, new_chat: 'true' });
    expect(parses(fresh)).toBe(true);
    // A queue mode stays: only steer needs a chat.
    expect(
      inputsOf(
        setStartChatRunIn({ ...existing, mode: 'queue' }, { kind: 'new' }),
      ).mode,
    ).toBe('queue');
  });

  it('refuses New chat while inputs only a chat takes are set, or Run in is an expression', () => {
    for (const key of [
      'attachments',
      'attachment_paths',
      'attachment_prompt_contexts',
      'file_references',
      'input_mode',
    ]) {
      const inputs = { ...base, chat_id: 'c1', [key]: '[]' };
      expect(setStartChatRunIn(inputs, { kind: 'new' })).toEqual({
        ok: false,
        reason: START_CHAT_REFUSALS.newChatNeedsChat,
      });
    }
    for (const key of ['mode', 'chat_id', 'new_chat']) {
      const inputs = { ...base, [key]: '${{ inputs.where }}' };
      expect(setStartChatRunIn(inputs, { kind: 'new' })).toEqual({
        ok: false,
        reason: START_CHAT_REFUSALS.runInExpression,
      });
    }
  });

  it('refuses a terminal chat whose own settings the step’s differ from', () => {
    const inputs = { ...base, approval_mode: 'ask' };
    // Any other chat takes the step's settings for the turn.
    expect(
      startChatSettingsConflict(inputs, {
        terminal: false,
        approvalMode: 'auto',
      }),
    ).toBeNull();
    expect(
      startChatSettingsConflict(inputs, {
        terminal: true,
        approvalMode: 'auto',
      }),
    ).not.toBeNull();
    // A terminal chat with no plan mode saved is out of plan mode.
    expect(
      startChatSettingsConflict(
        { ...base, plan_mode: 'true' },
        { terminal: true },
      ),
    ).not.toBeNull();
    expect(
      setStartChatRunIn(inputs, {
        kind: 'existing',
        chatId: 'c1',
        chat: { terminal: true, approvalMode: 'auto' },
      }).ok,
    ).toBe(false);
    expect(
      setStartChatRunIn(inputs, {
        kind: 'existing',
        chatId: 'c1',
        chat: { terminal: true, approvalMode: 'ask' },
      }).ok,
    ).toBe(true);
  });

  it('switches the message source both ways, leaving exactly one', () => {
    const fromFile = inputsOf(
      readStartChatMessageFromFile(
        { ...base, literal_text: 'true' },
        'message.md',
      ),
    );
    expect(fromFile).toEqual({
      project_id: 'canopy',
      task_id: 'zebra',
      text_file: 'message.md',
    });
    expect(parses(fromFile)).toBe(true);
    expect(readStartChatSetup(fromFile).messageSource).toBe('file');
    expect(setStartChatLiteral(fromFile, true).ok).toBe(false);
    const here = inputsOf(writeStartChatMessageHere(fromFile, 'Write it.'));
    expect(here).toEqual({ ...base, text: 'Write it.' });
    expect(parses(here)).toBe(true);
    expect(writeStartChatMessageHere(fromFile).ok).toBe(false);
    // References into the text refuse a switch.
    const referenced = { ...base, text_references: '[]' };
    expect(readStartChatMessageFromFile(referenced, 'm.md')).toEqual({
      ok: false,
      reason: START_CHAT_REFUSALS.referencesSet,
    });
  });

  it('sends the message a file holds, read by the executor', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'start-chat-')));
    writeFileSync(join(dir, 'message.md'), 'From the file.\n');
    const inputs = inputsOf(readStartChatMessageFromFile(base, 'message.md'));
    let sent: unknown;
    const bundled = join(dir, 'actions');
    const result = await runHostAction(
      {
        actionDir: join(bundled, 'send-agent-message'),
        metadata: { name: 'send-agent-message', runs: { using: 'host' } },
      } as never,
      {
        step: { id: 'send', uses: 'builtin/send-agent-message' } as never,
        runtime: {
          bundledActionsDir: bundled,
          executionsDir: join(dir, 'executions'),
          pipelineHostActions: {
            run: (request: unknown) => {
              sent = request;
              return Promise.resolve({ status: 'success', outputs: {} });
            },
          },
        } as never,
        signal: new AbortController().signal,
        executionId: 'run',
        jobId: 'j',
        stepId: 'send',
        attempt: 0,
        iteration: 1,
        cwd: dir,
        inputValues: asRun(inputs),
        logFile: join(dir, 'step.log'),
        logMetadata: {},
      },
    );
    expect(result.status).toBe('success');
    expect(sent).toMatchObject({
      action: 'send-agent-message',
      inputs: { text: 'From the file.\n' },
    });
  });

  it('keeps expressions it can’t set in More inputs', () => {
    const inputs = {
      ...base,
      model: '${{ inputs.model }}',
      mode: 'queue',
      speed: 'fast',
    };
    expect(startChatEditedInputs(inputs).has('model')).toBe(false);
    expect(Object.keys(startChatMoreInputs(inputs)).sort()).toEqual([
      'mode',
      'model',
      'speed',
    ]);
  });
});
