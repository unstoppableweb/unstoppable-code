import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Pipeline, Step } from '@canopy/execution-engine/types/pipeline';
import {
  parseMaxTurns,
  parsePermissionPreset,
  parseStructuredSchema,
  parseThinkingEffort,
  validateStructuredOutputInputs,
} from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';
import {
  initClaudeModels,
  initCodexModels,
} from '@canopy/execution-engine/model-catalog';
import { runHostAction } from '@canopy/execution-engine/node/pipelines/executor/host-action-runner';
import { parseSendAgentMessageInputs } from '@canopy/execution-engine/pipelines/host-send-agent-message';
import { normalizePipeline } from '@canopy/pipeline-interop/normalize-pipeline';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import { validatePauseInputRequest } from '@canopy/pipeline-interop/pause-input-validation';
import {
  ACTION_SETUP_SPECS,
  ASK_AN_AGENT_INPUTS,
  ASK_AN_AGENT_REFUSALS,
  CHECK_QUALITY_SETUP,
  EMPTY_REQUEST_INPUT_ROW,
  REQUEST_INPUT_SETUP,
  RUN_WORKFLOW_SETUP,
  SEND_WEB_REQUEST_SETUP,
  START_CHAT_REFUSALS,
  actionSetupEditedInputs,
  actionSetupMoreInputs,
  askAnAgentCollidingInputs,
  askAnAgentEditedInputs,
  askAnAgentExposesInherited,
  askAnAgentFastModeSettable,
  askAnAgentInputCollisions,
  askAnAgentInputsProblem,
  askAnAgentMaxTurnsSettable,
  askAnAgentOptionalFieldsSettable,
  askAnAgentPromptCollides,
  askAnAgentPromptFileResolvesBlank,
  askAnAgentRunnerVariable,
  askAnAgentSchemaCheckedAtRun,
  builtinActionId,
  clearAskAnAgentTools,
  isAskAnAgentPresetValue,
  isJsonInputValue,
  keepInMoreInputs,
  mergeMoreInputs,
  moreInputsOf,
  narrowEditedInputs,
  ownInput,
  readActionSetupRecord,
  readActionSetupValue,
  readAskAnAgentFields,
  readAskAnAgentPromptFromFile,
  readAskAnAgentSetup,
  readRequestInputRows,
  readStartChatMessageFromFile,
  readStartChatSetup,
  readWorkflowInputs,
  requestInputRowProblems,
  scriptWorkingDirectoryProblem,
  setActionSetupField,
  setAskAnAgentModel,
  setAskAnAgentResponse,
  setAskAnAgentTools,
  setScriptSetupField,
  setStartChatLiteral,
  setStartChatRunIn,
  setStartChatTarget,
  setStartChatTask,
  setWorkflowInputValue,
  setWorkflowStepInput,
  startChatEditedInputs,
  startChatMoreInputs,
  workflowInputEmptyOverride,
  workflowInputValueFits,
  workflowInputsNeedJson,
  workflowSetupLayout,
  writeActionSetupRecord,
  writeAskAnAgentFields,
  writeAskAnAgentPromptHere,
  writeRequestInputRows,
  writeStartChatMessageHere,
  writeWorkflowInputs,
  type ActionSetupEdit,
  type ActionSetupSpec,
  type AskAnAgentEdit,
  type AskAnAgentHarness,
  type StartChatEdit,
  type WorkflowStepInputs,
  type WorkflowStepInputValue,
} from '@canopy/ui-app/workflows';
import {
  buildStepTargetFromForm,
  readStepTargetForm,
  withStepTarget,
} from '@/lib/pipelineStepTarget';
import {
  readCronPreset,
  writeCronPreset,
  type CronPreset,
} from '@canopy/ui-shared/lib/cron-presets';
import {
  cronForPreset,
  describeSchedule,
  presetForCron,
  type SchedulePreset,
} from '@canopy/ui-shared/lib/schedule-presets';
import {
  botScheduleRow,
  botScheduleRows,
} from '@canopy/protocol/bots/bot-schedules';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import {
  designerAgentHarness,
  routerModelProblem,
} from '@/lib/designerAgentHarness';
import {
  firstRunWorkflowProblem,
  rememberListedChild,
  runWorkflowStepProblems,
} from '@/lib/runWorkflowStepProblems';

const ROOT = resolve(__dirname, '../../../..');
const CLAUDE_MODEL = 'golden-claude-model';
const CODEX_MODEL = 'golden-codex-model';

const shippedSteps = [
  'packages/desktop-shared/resources/pipelines',
  'example-pipelines',
].flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) => {
      const pipeline = parsePipelineText(
        readFileSync(join(ROOT, dir, file), 'utf8')
          .replaceAll('{{BRAND_EXPRESSION_ROOT}}', 'canopy')
          .replaceAll('{{BRAND_REPORT_ACTION_ID}}', 'pipeline-report')
          .replaceAll('{{BRAND_OUTPUT_VARIABLE_NAME}}', 'brandOutput')
          .replace(/\{\{BRAND_[A-Z_]+\}\}/g, 'BRAND'),
      );
      return Object.entries(pipeline.jobs).flatMap(([jobId, job]) =>
        job.steps.map((step, index) => {
          const inputs: WorkflowStepInputs = step.with ?? {};
          const name = `${dir}/${file} ${jobId}[${String(index)}]`;
          return { name, pipeline, step, inputs };
        }),
      );
    }),
);
const agentSteps = shippedSteps.filter(
  ({ step }) => workflowSetupLayout(step.uses) === 'ask-an-agent',
);

function specOf({ uses }: Step): ActionSetupSpec | undefined {
  if (uses === undefined) return undefined;
  return ACTION_SETUP_SPECS.find(
    ({ action }) => action === builtinActionId(uses),
  );
}

function inputsOf(edit: ActionSetupEdit): WorkflowStepInputs {
  if (!edit.ok) throw new Error(edit.reason);
  return edit.inputs;
}

function changedKeys(before: object, after: object): string[] {
  return Object.keys({ ...before, ...after }).filter(
    (key) =>
      JSON.stringify(Reflect.get(before, key)) !==
      JSON.stringify(Reflect.get(after, key)),
  );
}

function expectEach(
  ok: boolean,
  edits: Record<string, { readonly ok: boolean }>,
): void {
  const wrong = Object.entries(edits).filter(([, edit]) => edit.ok !== ok);
  expect(wrong.map(([name]) => name)).toEqual([]);
}

beforeAll(() => {
  initClaudeModels([{ id: CLAUDE_MODEL, label: 'Claude (golden)' }]);
  initCodexModels([{ id: CODEX_MODEL, label: 'Codex (golden)' }]);
});

describe('setting up a workflow step with a form', () => {
  function fieldEdit(
    spec: ActionSetupSpec,
    key: string,
    value: string,
  ): ActionSetupEdit {
    const field = spec.fields.find((candidate) => candidate.key === key);
    if (field === undefined) throw new Error(`no field ${key}`);
    return setActionSetupField(field, { url: 'https://example.com' }, value);
  }
  const http = (key: string, value: string): ActionSetupEdit =>
    fieldEdit(SEND_WEB_REQUEST_SETUP, key, value);

  it('keeps every shipped step as written, and each field changes only its own input', () => {
    const values = [
      'golden value',
      'other value',
      '7',
      '8',
      '{"X-Golden":"yes"}',
      '[{"key":"golden","label":"Golden","type":"string"}]',
    ];
    let edits = 0;
    for (const { name, step, inputs } of shippedSteps) {
      const spec = specOf(step);
      if (spec === undefined) continue;
      expect(workflowSetupLayout(step.uses)).toBe('action-form');
      const edited = actionSetupEditedInputs(spec, inputs);
      for (const field of spec.fields) {
        const value = readActionSetupValue(field, inputs);
        if (value.kind === 'value')
          expect([
            name,
            inputsOf(setActionSetupField(field, inputs, value.text)),
          ]).toEqual([name, inputs]);
        if (!edited.has(field.key)) continue;
        const choices =
          field.kind === 'select'
            ? field.options.map((option) => option.value)
            : field.kind === 'thinking'
              ? field.levels
              : values;
        const changes = choices.flatMap((choice) => {
          const edit = setActionSetupField(field, inputs, choice);
          const changed = edit.ok ? changedKeys(inputs, edit.inputs) : [];
          return changed.length > 0 ? [changed] : [];
        });
        expect([name, changes[0]]).toEqual([name, [field.key]]);
        edits += 1;
      }
    }
    expect(edits).toBeGreaterThan(0);
  });

  it('takes only values the action takes, and leaves what it cannot show in More inputs', () => {
    expectEach(false, {
      'blank address': http('url', ' '),
      'negative timeout': http('timeout_seconds', '-1'),
      'part of a retry': http('retries', '1.5'),
      'backwards status range': http('expected_status', '299-200'),
      'status word': http('expected_status', 'ok'),
      'score above 100': fieldEdit(CHECK_QUALITY_SETUP, 'threshold', '101'),
    });
    expectEach(true, {
      statuses: http('expected_status', '200, 201-204'),
      score: fieldEdit(CHECK_QUALITY_SETUP, 'threshold', '90'),
    });
    expect(inputsOf(http('retries', '3')).retries).toBe('3');
    const headers = writeActionSetupRecord([['Accept', 'application/json']]);
    expect(headers).toBe('{"Accept":"application/json"}');
    expect(readActionSetupRecord(headers ?? '')).toEqual([
      ['Accept', 'application/json'],
    ]);
    expect(readActionSetupRecord('{"a":1}')).toBeNull();
    const more = {
      method: '${{ inputs.method }}',
      headers: '{ "a": "b" }',
      timeout_seconds: '2.5',
      body_file: 'body.json',
    };
    const inputs = { url: 'https://example.com', ...more };
    expect(
      actionSetupMoreInputs(
        inputs,
        actionSetupEditedInputs(SEND_WEB_REQUEST_SETUP, inputs),
      ),
    ).toEqual(more);
  });

  it('writes a script’s folder only when the workflow would load with it', () => {
    const step: Step = { run: 'echo hi', shell: 'bash' };
    expect(setScriptSetupField(step, 'run', '')).toEqual({
      run: '',
      shell: 'bash',
    });
    expect(setScriptSetupField(step, 'shell', undefined)).toEqual({
      run: 'echo hi',
    });
    const load = (folder: string) => (): unknown =>
      normalizePipeline(
        parsePipelineText(
          `name: Script\non:\n  dispatch: {}\njobs:\n  build:\n    steps:\n      - run: echo hi\n        working_directory: ${setScriptSetupField(step, 'working_directory', folder).working_directory}\n`,
        ),
      );
    expect(scriptWorkingDirectoryProblem('packages/core')).toBeNull();
    expect(JSON.stringify(load('packages/core')())).toContain(
      '"packages/core"',
    );
    expect(scriptWorkingDirectoryProblem('/tmp')).not.toBeNull();
    expect(load('/tmp')).toThrow();
    expect(scriptWorkingDirectoryProblem('C:relative')).not.toBeNull();
  });
});

describe('setting up Ask for input', () => {
  const row = { ...EMPTY_REQUEST_INPUT_ROW, key: 'ok', label: 'OK' };
  const number = { ...row, type: 'number' as const };
  const choice = { ...row, type: 'choice' as const, optionsText: 'a\nb' };
  const bounded = { ...number, minText: '1', maxText: '5' };
  const asked = (
    rows: Parameters<typeof writeRequestInputRows>[0],
  ): ReturnType<typeof validatePauseInputRequest> => {
    const fields: unknown = JSON.parse(writeRequestInputRows(rows) ?? '[]');
    return validatePauseInputRequest({ fields });
  };

  it('shows fields as rows and writes them back as the run takes them', () => {
    const shipped = shippedSteps.flatMap(({ step, inputs }) =>
      specOf(step) === REQUEST_INPUT_SETUP && typeof inputs.fields === 'string'
        ? [inputs.fields]
        : [],
    );
    let shown = 0;
    for (const fields of [
      ...shipped,
      '[{"key":"decision","label":"Decision","type":"choice","options":["approve","revise"],"required":true}]',
    ]) {
      const rows = readRequestInputRows(fields);
      if (rows === null) continue;
      shown += 1;
      const written = writeRequestInputRows(rows) ?? '[]';
      expect(JSON.parse(written)).toEqual(JSON.parse(fields));
      expect(asked(rows)).toBeDefined();
    }
    expect(shown).toBeGreaterThan(1);
    const rows = [
      row,
      { ...bounded, key: 'n', defaultText: '2' },
      { ...choice, key: 'c', defaultText: 'b' },
      {
        ...row,
        key: 'b',
        type: 'boolean' as const,
        defaultText: 'true',
        required: true,
      },
      { ...row, key: 's', multiline: true, description: 'More' },
    ];
    expect(requestInputRowProblems(rows)).toEqual(rows.map(() => null));
    expect(asked(rows)?.fields).toHaveLength(5);
  });

  it('refuses the rows the run would refuse', () => {
    for (const refused of [
      { ...row, key: 'a b' },
      { ...row, key: '1a' },
      { ...row, label: ' ' },
      { ...choice, optionsText: '' },
      { ...choice, defaultText: 'c' },
      { ...number, minText: '5', maxText: '1' },
      { ...number, defaultText: 'x' },
    ]) {
      expect(requestInputRowProblems([refused])).not.toEqual([null]);
      expect(asked([refused])).toBeUndefined();
    }
    for (const refused of [
      { ...choice, optionsText: 'a\n  ', required: true },
      { ...bounded, defaultText: '0' },
      { ...bounded, defaultText: '6' },
    ])
      expect(requestInputRowProblems([refused])).not.toEqual([null]);
    expect(requestInputRowProblems([row, row])[1]).not.toBeNull();
    for (const key of ['defaultText', 'minText']) {
      const unsafe = { ...number, [key]: '9007199254740993' };
      expect(requestInputRowProblems([unsafe])).not.toEqual([null]);
      expect(writeRequestInputRows([unsafe])).not.toContain('9007199254740992');
    }
  });

  it('leaves fields as text when rows would lose part of them', () => {
    const deep = '['.repeat(4000) + ']'.repeat(4000);
    for (const rest of [
      '"type":"string","required":false',
      '"type":"string","options":["x"]',
      `"type":"string","x":${deep}`,
      `"type":"string","required":${deep}`,
      '"type":"choice","options":["x\\ry","z"]',
      '"type":"choice","options":[{"toString":1}]',
    ])
      expect(
        readRequestInputRows(`[{"key":"a","label":"A",${rest}}]`),
      ).toBeNull();
    expect(
      readRequestInputRows('[{"type":"string","label":"A","key":"a"}]'),
    ).not.toBeNull();
  });
});

describe('setting up Run another workflow', () => {
  const count = { name: 'n', type: 'number' as const };

  it('changes one input or where it runs, and nothing else', () => {
    const own = { pipeline: 'deploy', inputs: '{"a":"b"}' };
    const steps: { step: Step; inputs: WorkflowStepInputs }[] = [
      ...shippedSteps.filter(({ step }) => specOf(step) === RUN_WORKFLOW_SETUP),
      {
        inputs: own,
        step: {
          uses: 'builtin/run-pipeline',
          with: own,
          target: { scope: 'directory', path: 'sub' },
        },
      },
    ];
    for (const { step, inputs } of steps) {
      const values = readWorkflowInputs(
        inputs.inputs === undefined ? undefined : String(inputs.inputs),
      );
      if (values !== null)
        expect(
          Object.entries(
            setWorkflowInputValue(
              values,
              { name: 'golden', type: 'string' },
              'yes',
            ) ?? {},
          ),
        ).toEqual([...Object.entries(values), ['golden', 'yes']]);
      const form = readStepTargetForm(step.target);
      if (step.target !== undefined)
        expect(buildStepTargetFromForm(form)).toEqual(step.target);
      const moved = withStepTarget(
        step,
        buildStepTargetFromForm({ ...form, scope: 'global' }),
      );
      expect(moved.target).toEqual({ scope: 'global' });
      expect(changedKeys(step, moved)).toEqual(['target']);
    }
  });

  it('stores each input as its type, or refuses it', () => {
    const values = { a: 'x', n: 2, flag: true };
    expect(
      writeWorkflowInputs(setWorkflowInputValue(values, count, '3') ?? {}),
    ).toBe('{"a":"x","n":3,"flag":true}');
    expect(setWorkflowInputValue(values, count, '')).toEqual({
      a: 'x',
      flag: true,
    });
    expect(
      ['2.50', '1e3', '1e', '9007199254740992'].map((text) =>
        setWorkflowInputValue({}, count, text),
      ),
    ).toEqual([{ n: 2.5 }, { n: 1000 }, null, null]);
    const mode = { name: 'mode', type: 'choice' as const, options: ['fast'] };
    expect(
      setWorkflowInputValue({}, { ...mode, options: [' ', 'a'] }, ' '),
    ).toEqual({ mode: ' ' });
    expect([
      workflowInputValueFits({ name: 'b', type: 'boolean' }, 'true'),
      workflowInputValueFits(count, '3'),
      workflowInputValueFits(
        { ...mode, resolveChoice: (text) => text.replace('$cheap', 'fast') },
        '$cheap',
      ),
    ]).toEqual([true, true, true]);
    expect([
      workflowInputValueFits(count, 'x'),
      workflowInputValueFits(
        { name: 'cfg', type: 'json', defaultText: '{}' },
        '',
      ),
      workflowInputValueFits({ ...mode, defaultText: 'fast' }, ''),
    ]).toEqual([false, false, false]);
    const branch = {
      name: 'branch',
      type: 'string' as const,
      defaultText: 'main',
    };
    expect(workflowInputEmptyOverride(branch, '')).toBe(true);
    expect(workflowInputEmptyOverride(branch, undefined)).toBe(false);
  });

  it('leaves inputs as text when boxes would change them', () => {
    for (const text of [
      '{"a":"${{ inputs.a }}"}',
      '{"a":"\\u0024{{ inputs.a }}"}',
      '{"n":1e400}',
      '{"n":12345678901234567890}',
      '[1]',
      '{"a":{"b":1}}',
    ])
      expect(readWorkflowInputs(text)).toBeNull();
    expect(isJsonInputValue(JSON.parse('{"a":[1,2,{"b":null}]}'))).toBe(true);
    expect(isJsonInputValue(JSON.parse('1e400'))).toBe(false);
    const crlf = JSON.stringify({ branch: 'a\r\nb', n: 1 });
    expect(workflowInputsNeedJson(crlf)).toBe(true);
    expect(readWorkflowInputs(crlf)).toEqual({ branch: 'a\r\nb', n: 1 });
    expect(workflowInputsNeedJson('{"branch":"a\\nb"}')).toBe(false);
    const odd =
      readWorkflowInputs('{"__proto__":"x","toString":"y","b":"y"}') ?? {};
    expect(ownInput(odd, 'toString')).toBe('y');
    expect(ownInput({}, 'toString')).toBeUndefined();
    expect(
      writeWorkflowInputs(
        setWorkflowInputValue(odd, { name: 'b', type: 'string' }, 'z') ?? {},
      ),
    ).toBe('{"__proto__":"x","toString":"y","b":"z"}');
  });

  it('refuses a folder set twice, or a place the workflow cannot run', () => {
    const problems = (
      cwd: string | boolean,
      path: string,
    ): ReturnType<typeof runWorkflowStepProblems> =>
      runWorkflowStepProblems({ cwd }, { scope: 'directory', path }, [
        'worktree',
      ]);
    for (const [cwd, path] of [
      ['pkg', 'sub'],
      ['pkg', 'sub/${{'],
      ['pkg', 'sub/${{ inputs.dir }}'],
      [false, 'sub'],
    ] as const) {
      expect(problems(cwd, path).scope).not.toBeNull();
      expect(problems(cwd, path).cwdAndPath).not.toBeNull();
    }
    expect(problems('${{ inputs.dir }}', 'sub').cwdAndPath).toBeNull();
    expect(
      runWorkflowStepProblems({}, { scope: 'inherit' }, ['worktree']).scope,
    ).toBeNull();
    expect(
      runWorkflowStepProblems({}, { scope: 'global' }, null).scope,
    ).toBeNull();
  });

  it('holds the save for a workflow that cannot run there or lacks an input', async () => {
    const child = (rest: Partial<Pipeline>): Pipeline => ({
      name: 'wt',
      on: { workflow: { inputs: { branch: { type: 'string' } } } },
      jobs: { a: { steps: [{ run: 'ls' }] } },
      ...rest,
    });
    const saving = (
      called: Pipeline,
      rest: Partial<Step>,
      listed: string | null = 'wt',
    ): ReturnType<typeof firstRunWorkflowProblem> => {
      const step: Step = {
        uses: 'builtin/run-pipeline',
        with: { pipeline: 'wt' },
        ...rest,
      };
      rememberListedChild(step, listed);
      return firstRunWorkflowProblem(
        {
          name: 'p',
          on: { dispatch: {}, plan_ready: {} },
          jobs: { a: { steps: [{ run: 'ls' }, step] } },
        },
        () => Promise.resolve(called),
      );
    };
    const target = { scope: 'global' as const };
    const inWorktree = child({ scope: 'worktree' });
    expect(await saving(inWorktree, { target })).toMatchObject({
      jobId: 'a',
      stepIndex: 1,
    });
    expect(await saving(inWorktree, { target }, null)).toBeNull();
    expect(await saving(child({ scope: 'global' }), { target })).toBeNull();
    const triggered = child({
      on: {
        dispatch: { inputs: { run_only: { type: 'string' } } },
        plan_ready: { inputs: { plan_only: { type: 'string' } } },
      },
    });
    const planned = "canopy.event_name == 'plan_ready'";
    const both = '{"plan_only":"x","run_only":"y"}';
    for (const [called, inputs, when, missing] of [
      [child({}), '{"branch":"main"}', undefined, null],
      [child({}), '{"branch":"main","gone":"x"}', undefined, 'gone'],
      [triggered, '{"plan_only":"x"}', planned, null],
      [triggered, '{"run_only":"x"}', planned, 'run_only'],
      [triggered, both, undefined, 'different triggers'],
      [triggered, both, "canopy.event_name == 'task_ready'", null],
    ] as const) {
      const problem = await saving(called, {
        with: { pipeline: 'wt', inputs },
        ...(when === undefined ? {} : { if: when }),
      });
      if (missing === null) expect(problem).toBeNull();
      else expect(problem?.message).toContain(missing);
    }
  });
});

describe('schedules', () => {
  const now = new Date('2026-12-18T09:00:00.000Z');
  const later = '2026-12-19T09:00:00.000Z';
  const earlier = '2026-12-17T09:00:00.000Z';
  const weekdays = '0 9 * * 1-5';

  const activity = (
    fields: Partial<ScheduledActivity> = {},
  ): ScheduledActivity => ({
    version: 1,
    id: 'routine-1',
    name: 'Morning summary',
    enabled: true,
    schedule: { kind: 'cron', expression: weekdays, timezone: 'local' },
    action: {
      type: 'app_advisor_prompt',
      botId: 'bot_desk',
      prompt: 'Summarize yesterday SECRET-PROMPT',
    },
    createdAt: earlier,
    updatedAt: earlier,
    nextRunAt: later,
    failureCount: 0,
    ...fields,
  });
  const rowOf = (
    fields: Partial<ScheduledActivity>,
  ): ReturnType<typeof botScheduleRow> => botScheduleRow(activity(fields), now);
  const storedRowOf = (fields: object): ReturnType<typeof botScheduleRow> =>
    botScheduleRow({ ...activity(), ...fields }, now);

  it('writes a trigger’s cron from a preset and reads any other as Custom, unchanged', () => {
    const presets: [CronPreset, string][] = [
      [{ kind: 'hourly', minute: 45 }, '45 * * * *'],
      [{ kind: 'daily', hour: 23, minute: 30 }, '30 23 * * *'],
      [{ kind: 'weekly', days: [1, 2, 3, 4, 5], hour: 9, minute: 0 }, weekdays],
      [{ kind: 'weekly', days: [0, 6], hour: 10, minute: 15 }, '15 10 * * 0,6'],
      [{ kind: 'monthly', day: 31, hour: 18, minute: 45 }, '45 18 31 * *'],
    ];
    for (const [preset, text] of presets) {
      expect(writeCronPreset(preset)).toBe(text);
      expect(readCronPreset(text)).toEqual(preset);
    }
    for (const expression of [
      '*/15 * * * *',
      '0 9 * * 1,2,3,4,5',
      '0 9 * * 6,0',
      '00 9 * * *',
      '0 9 1 1 *',
      '0 9 1 * 1',
      '0  9 * * *',
      ' 0 9 * * *',
      '0 9 * * 7',
      '0 24 * * *',
      'not cron',
    ])
      expect(readCronPreset(expression)).toEqual({
        kind: 'custom',
        expression,
      });
  });

  it('writes a Bot’s cron from a preset, keeps any other, and says it in words', () => {
    const presets: [SchedulePreset, string, string][] = [
      [{ kind: 'hourly' }, '0 * * * *', 'Every hour'],
      [{ kind: 'daily', hour: 0, minute: 5 }, '5 0 * * *', '00:05'],
      [
        { kind: 'weekdays', hour: 9, minute: 0 },
        weekdays,
        'Every weekday at 09:00',
      ],
      [
        { kind: 'weekly', day: 0, hour: 23, minute: 59 },
        '59 23 * * 0',
        '23:59',
      ],
    ];
    for (const [preset, expression, text] of presets) {
      const words: unknown = expect.stringContaining(text);
      expect(cronForPreset(preset)).toBe(expression);
      expect(presetForCron(expression)).toEqual(preset);
      expect(describeSchedule({ kind: 'cron', expression })).toEqual({
        kind: 'cron',
        expression,
        words,
        showCron: false,
      });
    }
    for (const preset of [
      { kind: 'daily', hour: 24, minute: 0 },
      { kind: 'weekly', day: 7, hour: 9, minute: 0 },
      { kind: 'weekdays', hour: 9, minute: 1.5 },
    ] as const)
      expect(cronForPreset(preset)).toBeNull();
    for (const expression of [
      '5 * * * *',
      '0 9 1 * *',
      '0 9 * * 1,3',
      '0 9 * * 7',
      '00 9 * * *',
      '0  9 * * *',
      ' 0 9 * * *',
      '0 9 * 1 *',
      'nonsense',
    ]) {
      const preset = presetForCron(expression);
      expect(preset).toEqual({ kind: 'custom', expression });
      expect(cronForPreset(preset)).toBe(expression);
    }
    for (const [expression, words] of [
      ['*/15 * * * *', 'Every 15 minutes'],
      ['*/7 * * * *', null],
    ] as const)
      expect(describeSchedule({ kind: 'cron', expression })).toMatchObject({
        words,
        showCron: true,
      });
  });

  it('shows a Bot routine’s status, next run and last result', () => {
    expect(
      rowOf({
        lastResult: {
          status: 'failure',
          completedAt: earlier,
          message: 'SECRET-MESSAGE',
        },
      }),
    ).toEqual({
      id: 'routine-1',
      name: 'Morning summary',
      kind: 'chat',
      schedule: { kind: 'cron', expression: weekdays },
      status: { kind: 'on' },
      nextRunAt: later,
      lastResult: { status: 'failure', completedAt: earlier },
      local: true,
      switchable: true,
    });
    const off = rowOf({ enabled: false, disabledReason: 'Bot deleted.' });
    expect(off).toMatchObject({
      status: { kind: 'off', reason: 'Bot deleted.' },
      switchable: true,
    });
    expect(off).not.toHaveProperty('nextRunAt');
    for (const nextRunAt of [earlier, 'tomorrow'])
      expect(rowOf({ nextRunAt }).nextRunAt).toBeUndefined();
    for (const [scheduledFor, kind] of [
      [later, 'waiting-for-usage-limit'],
      [earlier, 'on'],
    ] as const)
      expect(
        rowOf({
          usageLimitWait: { provider: 'claude', scheduledFor, since: earlier },
        }).status,
      ).toEqual({ kind });
    expect(
      storedRowOf({ lastResult: { status: 'later', completedAt: 'x' } })
        .lastResult,
    ).toBeUndefined();
  });

  it('never lets a held, cloud or unreadable schedule be switched on', () => {
    for (const [reviewHold, hold] of [
      ['shared-bot', 'shared-bot'],
      ['bot-template', 'bot-template'],
      ['from-the-future', 'other'],
      ['', 'other'],
    ]) {
      const held = storedRowOf({ reviewHold });
      expect(held).toMatchObject({
        status: { kind: 'held', hold },
        switchable: false,
      });
      expect(held.nextRunAt).toBeUndefined();
    }
    for (const schedule of [
      { kind: 'cron', expression: '61 9 * * *', timezone: 'local' },
      { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' },
      { kind: 'rrule', rule: 'FREQ=DAILY', timezone: 'local' },
      { kind: 'one_time', runAt: 'soon', timezone: 'local' },
    ])
      expect(storedRowOf({ schedule })).toMatchObject({
        schedule: { kind: 'unknown' },
        local: true,
        switchable: false,
      });
    for (const executionLocation of ['cloud', 'mars'])
      expect(rowOf({ executionLocation })).toMatchObject({
        schedule: { kind: 'cron', expression: weekdays },
        local: false,
        switchable: false,
      });
    expect(
      rowOf({
        schedule: { kind: 'one_time', runAt: later, timezone: 'local' },
      }),
    ).toMatchObject({
      schedule: { kind: 'once', runAt: later },
      switchable: true,
    });
  });

  it('lists the Bot’s own schedules by name, never a chat’s sends or anything private', () => {
    const storedAction: ScheduledActivity['action'] = {
      type: 'worktree_pipeline',
      target: { kind: 'global' },
      pipelineId: 'pipeline-1',
      inputs: { token: 'SECRET-INPUT' },
    };
    const owned = (chatEditable: boolean): Partial<ScheduledActivity> => ({
      ownedPipeline: { pipelineId: 'pipeline-1', chatEditable, storedAction },
    });
    const workflowSchedule = {
      pipelineId: 'pipeline-1',
      owner: true,
      agentOrigin: false,
    };
    const rows = botScheduleRows(
      [
        activity({ id: 'b', name: 'Weekly report' }),
        activity({ id: 'a', name: 'Daily digest' }),
        activity({
          id: 'send',
          action: {
            type: 'worktree_session_prompt',
            workspaceId: 'bot_desk',
            worktreeId: 'w',
            chatId: 'c',
            prompt: 'later',
            purpose: 'scheduled_send',
          },
        }),
        activity({
          id: 'resume',
          action: {
            type: 'pipeline_execution_resume',
            executionId: 'e',
            statusReasonIds: [],
            provider: 'claude',
            purpose: 'usage_limit_resume',
            pipelineName: 'p',
          },
        }),
        activity({
          id: 'home',
          action: {
            type: 'worktree_prompt',
            workspaceId: 'w',
            prompt: 'x',
            purpose: 'scheduled_task',
          },
        }),
        activity({
          id: 'c',
          name: 'Daily digest',
          lastResult: {
            status: 'success',
            completedAt: earlier,
            message: 'SECRET-MESSAGE',
          },
        }),
        activity({ id: 'w1', name: 'X', workflowSchedule, ...owned(true) }),
        activity({ id: 'w2', name: 'Y', ...owned(false) }),
        activity({
          id: 'w3',
          name: 'Z',
          action: storedAction,
          workflowSchedule,
        }),
      ],
      now,
    );
    expect(rows.map(({ id, kind }) => [id, kind])).toEqual([
      ['a', 'chat'],
      ['c', 'chat'],
      ['b', 'chat'],
      ['w1', 'chat'],
      ['w2', 'workflow'],
      ['w3', 'workflow'],
    ]);
    expect(JSON.stringify(rows)).not.toMatch(
      /SECRET|prompt|message|inputs|botId/,
    );
  });
});

describe('setting up Start chat', () => {
  const place = { project_id: 'canopy', task_id: 'zebra' };
  const base: WorkflowStepInputs = { ...place, text: 'Summarize the run.' };
  const asRun = (inputs: WorkflowStepInputs): Record<string, string> =>
    Object.fromEntries(
      Object.entries(inputs).map(([key, value]) => [key, String(value)]),
    );
  const accepted = (edit: StartChatEdit): WorkflowStepInputs => {
    const inputs = inputsOf(edit);
    expect(parseSendAgentMessageInputs(asRun(inputs))).toMatchObject({
      ok: true,
    });
    return inputs;
  };

  it('writes only each field’s own inputs and keeps a literal message as typed', () => {
    expect(workflowSetupLayout('builtin/send-agent-message')).toBe(
      'start-chat',
    );
    expect(accepted(setStartChatTask(base, 'otter'))).toEqual({
      ...base,
      task_id: 'otter',
    });
    expect(accepted(setStartChatTarget(base, 'bot', 'app_advisor'))).toEqual({
      bot_id: 'app_advisor',
      task_id: 'zebra',
      text: base.text,
    });
    const text = 'Keep ${{ inputs.raw }} as typed.\n';
    const literal = accepted(setStartChatLiteral({ ...base, text }, true));
    expect(literal).toEqual({ ...base, text, literal_text: 'true' });
    expect(parseSendAgentMessageInputs(asRun(literal))).toMatchObject({
      value: { literalText: true, text: { kind: 'inline', text } },
    });
    expect(accepted(setStartChatLiteral(literal, false))).toEqual({
      ...base,
      text,
    });
    const typed = {
      model: '${{ inputs.model }}',
      mode: 'queue',
      speed: 'fast',
    };
    expect(startChatEditedInputs({ ...base, ...typed }).has('model')).toBe(
      false,
    );
    expect(startChatMoreInputs({ ...base, ...typed })).toEqual(typed);
  });

  it('switches between a new and an existing chat, or refuses', () => {
    for (const [inputs, runIn] of [
      [{}, { kind: 'default', reusesEmpty: false }],
      [{ replace_empty_chat: 'true' }, { kind: 'default', reusesEmpty: true }],
      [{ new_chat: 'true' }, { kind: 'new' }],
      [{ chat_id: 'c1' }, { kind: 'existing' }],
    ] as const)
      expect(readStartChatSetup({ ...base, ...inputs }).runIn).toMatchObject(
        runIn,
      );
    const existing = accepted(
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
    const toNew = (inputs: WorkflowStepInputs): StartChatEdit =>
      setStartChatRunIn(inputs, { kind: 'new' });
    expect(accepted(toNew({ ...existing, mode: 'steer' }))).toEqual({
      ...base,
      new_chat: 'true',
    });
    expect(inputsOf(toNew({ ...existing, mode: 'queue' })).mode).toBe('queue');
    for (const key of [
      'attachments',
      'attachment_paths',
      'attachment_prompt_contexts',
      'file_references',
      'input_mode',
    ])
      expect(toNew({ ...existing, [key]: '[]' })).toEqual({
        ok: false,
        reason: START_CHAT_REFUSALS.newChatNeedsChat,
      });
    for (const key of ['mode', 'chat_id', 'new_chat'])
      expect(toNew({ ...base, [key]: '${{ inputs.where }}' })).toEqual({
        ok: false,
        reason: START_CHAT_REFUSALS.runInExpression,
      });
    const into = (
      inputs: WorkflowStepInputs,
      chat: { terminal: boolean; approvalMode?: 'auto' | 'ask' },
    ): StartChatEdit =>
      setStartChatRunIn(
        { ...base, ...inputs },
        { kind: 'existing', chatId: 'c1', chat },
      );
    const ask = { approval_mode: 'ask' };
    expectEach(false, {
      'other approvals': into(ask, { terminal: true, approvalMode: 'auto' }),
      'plan mode': into({ plan_mode: 'true' }, { terminal: true }),
    });
    expectEach(true, {
      'same approvals': into(ask, { terminal: true, approvalMode: 'ask' }),
      'not a terminal': into(ask, { terminal: false, approvalMode: 'auto' }),
    });
  });

  it('takes the message from one place, and sends what the file holds', async () => {
    const fromFile = accepted(
      readStartChatMessageFromFile(
        { ...base, literal_text: 'true' },
        'message.md',
      ),
    );
    expect(fromFile).toEqual({ ...place, text_file: 'message.md' });
    expect(readStartChatSetup(fromFile).messageSource).toBe('file');
    expect(accepted(writeStartChatMessageHere(fromFile, 'Write it.'))).toEqual({
      ...place,
      text: 'Write it.',
    });
    expectEach(false, {
      'literal file': setStartChatLiteral(fromFile, true),
      'no text': writeStartChatMessageHere(fromFile),
    });
    expect(
      readStartChatMessageFromFile({ ...base, text_references: '[]' }, 'm.md'),
    ).toEqual({ ok: false, reason: START_CHAT_REFUSALS.referencesSet });
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'start-chat-')));
    writeFileSync(join(dir, 'message.md'), 'From the file.\n');
    let sent: unknown;
    const run = (request: unknown): Promise<object> => {
      sent = request;
      return Promise.resolve({ status: 'success', outputs: {} });
    };
    const bundledActionsDir = join(dir, 'actions');
    const result = await runHostAction(
      {
        actionDir: join(bundledActionsDir, 'send-agent-message'),
        metadata: { name: 'send-agent-message', runs: { using: 'host' } },
      } as never,
      {
        step: { id: 'send', uses: 'builtin/send-agent-message' } as never,
        runtime: {
          bundledActionsDir,
          executionsDir: join(dir, 'executions'),
          pipelineHostActions: { run },
        } as never,
        signal: new AbortController().signal,
        executionId: 'run',
        jobId: 'j',
        stepId: 'send',
        attempt: 0,
        iteration: 1,
        cwd: dir,
        inputValues: asRun(fromFile),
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
});

describe('setting up Ask an agent', () => {
  const object = '{"type":"object"}';
  const expression = '${{ inputs.tools }}';
  const asks = (inputs: WorkflowStepInputs = {}): WorkflowStepInputs => ({
    prompt: 'Check it.',
    ...inputs,
  });
  const tools = (permission_preset: string): WorkflowStepInputs =>
    asks({ permission_preset });
  const answering = (structured_output_schema: string): WorkflowStepInputs =>
    asks({ structured_output_schema });
  const field = (
    name: string,
    required = true,
  ): { name: string; type: 'string'; required: boolean } => ({
    name,
    type: 'string',
    required,
  });
  const answersWith = (
    inputs: WorkflowStepInputs,
    names: readonly string[],
  ): AskAnAgentEdit =>
    setAskAnAgentResponse(inputs, {
      kind: 'fields',
      fields: names.map((name) => field(name)),
    });
  const answersIn = (
    inputs: WorkflowStepInputs,
    text: string,
    harness?: AskAnAgentHarness,
  ): AskAnAgentEdit =>
    setAskAnAgentResponse(inputs, { kind: 'schema', text }, harness);
  const toCodex = (inputs: WorkflowStepInputs): AskAnAgentEdit =>
    setAskAnAgentModel(inputs, CODEX_MODEL, 'codex', 'claude');
  const harnessOf = (
    model: WorkflowStepInputValue | undefined,
  ): AskAnAgentHarness => designerAgentHarness({}, model);
  const problem = (
    before: WorkflowStepInputs,
    change: WorkflowStepInputs,
  ): string | null =>
    askAnAgentInputsProblem(before, { ...before, ...change }, harnessOf);
  const runs = (inputs: WorkflowStepInputs): void => {
    const literal = (key: string): string | undefined => {
      const value = inputs[key];
      return value === undefined || String(value).includes('${{')
        ? undefined
        : String(value);
    };
    validateStructuredOutputInputs(
      parsePermissionPreset(literal('permission_preset')),
      parseStructuredSchema(literal('structured_output_schema')),
    );
    parseThinkingEffort(literal('thinking_effort'));
    parseMaxTurns(literal('max_turns'));
  };

  it('keeps every shipped step as written, and changes only what is edited', () => {
    expect(agentSteps.length).toBeGreaterThanOrEqual(10);
    for (const { name, pipeline, inputs } of agentSteps) {
      const { tools: preset, model, response } = readAskAnAgentSetup(inputs);
      const edited = askAnAgentEditedInputs(inputs);
      const harness = designerAgentHarness(pipeline, inputs.model);
      const same = [
        mergeMoreInputs(inputs, edited, moreInputsOf(inputs, edited)),
        ...ASK_AN_AGENT_INPUTS.filter(
          (key) => edited.has(key) || inputs[key] === undefined,
        ).map((key) => setWorkflowStepInput(inputs, key, inputs[key])),
      ];
      if (preset.kind === 'value')
        same.push({
          ...inputsOf(setAskAnAgentTools(inputs, preset.value, harness)),
        });
      if (model.kind !== 'other')
        same.push({
          ...inputsOf(
            setAskAnAgentModel(
              inputs,
              model.kind === 'value' ? model.value : undefined,
              harness,
            ),
          ),
        });
      if (inputs.permission_preset !== 'plan' || response.kind === 'text')
        same.push({ ...inputsOf(setAskAnAgentResponse(inputs, response)) });
      for (const next of same) expect([name, next]).toEqual([name, inputs]);
      for (const key of ASK_AN_AGENT_INPUTS)
        if (edited.has(key) && !key.startsWith('prompt'))
          expect(
            changedKeys(inputs, setWorkflowStepInput(inputs, key, 'changed')),
          ).toEqual([key]);
      const answered = answersWith(inputs, ['ok']);
      if (answered.ok)
        expect(changedKeys(inputs, answered.inputs)).toEqual([
          'structured_output_schema',
        ]);
      for (const edit of [
        answered,
        setAskAnAgentTools(inputs, 'read_only', harness),
        setAskAnAgentTools(inputs, 'plan', harness),
        setAskAnAgentResponse(inputs, { kind: 'text' }),
        setAskAnAgentModel(inputs, CODEX_MODEL, 'codex'),
      ])
        if (edit.ok) expect(() => runs(edit.inputs)).not.toThrow();
    }
  });

  it('knows which agent a model runs on, or says it does not', () => {
    const alias = (defaults: unknown): unknown => [
      { id: 'reviewer', name: 'R', defaults },
    ];
    for (const [model, harness] of [
      [undefined, 'claude'],
      [CLAUDE_MODEL, 'claude'],
      [CODEX_MODEL, 'codex'],
      ['not-a-known-model', 'unknown'],
      ['${{ inputs.model }}', 'unknown'],
      ['constructor', 'unknown'],
      ['__proto__', 'unknown'],
      ['$cheap', 'unknown'],
    ] as const)
      expect([model, harnessOf(model)]).toEqual([model, harness]);
    for (const model_aliases of [
      'reviewer',
      { reviewer: 'x' },
      [null, 3],
      alias({ base: CLAUDE_MODEL }),
      alias(null),
      alias(['a']),
      alias({ base: CLAUDE_MODEL, plugin_collection_id: 3 }),
    ])
      expect(
        designerAgentHarness(
          Object.fromEntries([['model_aliases', model_aliases]]),
          'reviewer',
        ),
      ).toBe('unknown');
    expect(
      (['claude', 'codex', 'other'] as const).map((harness) => [
        askAnAgentFastModeSettable(harness),
        askAnAgentMaxTurnsSettable(harness),
      ]),
    ).toEqual([
      [false, true],
      [true, false],
      [false, false],
    ]);
  });

  it('gives a step no tools only on a model known to allow it', () => {
    const none = tools('none');
    expectEach(false, {
      'none on Codex': setAskAnAgentTools(asks(), 'none', 'codex'),
      'none on an unknown model': setAskAnAgentTools(asks(), 'none', 'unknown'),
      'Codex with none': toCodex(tools(' none ')),
      'Codex with a quoted none': toCodex(tools("${{ ' none ' }}")),
      'Codex with an expression': toCodex(tools(expression)),
      'Codex with none under another name': toCodex(
        asks({ 'permission-preset': 'none' }),
      ),
      'unknown model with none': setAskAnAgentModel(none, 'new', 'unknown'),
    });
    expectEach(true, {
      'none on Claude': setAskAnAgentTools(asks(), 'none', 'claude'),
      'Claude with none': setAskAnAgentModel(none, CLAUDE_MODEL, 'claude'),
      'another agent with none': setAskAnAgentModel(none, 'cursor:x', 'other'),
      'Codex with a quoted read only': toCodex(tools("${{ 'read_only' }}")),
      'one unknown model for another': setAskAnAgentModel(
        asks({ model: '${{ inputs.model }}', permission_preset: expression }),
        'new',
        'unknown',
        'unknown',
      ),
    });
    expect(
      problem(
        asks({
          model: '${{ inputs.model }}',
          permission_preset: "${{ 'none' }}",
        }),
        { model: CODEX_MODEL },
      ),
    ).toBe(ASK_AN_AGENT_REFUSALS.noToolsModel);
    expect(routerModelProblem({}, none, CODEX_MODEL)).not.toBeNull();
    expect([
      routerModelProblem({}, {}, CODEX_MODEL),
      routerModelProblem({}, tools('read_only'), CODEX_MODEL),
      routerModelProblem({}, none, CLAUDE_MODEL),
    ]).toEqual([null, null, null]);
  });

  it('never combines Plan with a response schema', () => {
    const shouted = asks({ STRUCTURED_OUTPUT_SCHEMA: object });
    expectEach(false, {
      fields: answersWith(tools(' plan '), ['done']),
      schema: answersIn(tools('plan'), object),
      'quoted plan': answersIn(tools("${{ 'plan' }}"), object),
      'maybe plan': answersWith(tools(expression), ['done']),
      'plan under another name': answersIn(
        asks({ 'permission-preset': 'plan' }),
        object,
      ),
      'plan with a schema': setAskAnAgentTools(
        answering(object),
        'plan',
        'claude',
      ),
      'plan with one under another name': setAskAnAgentTools(
        shouted,
        'plan',
        'claude',
      ),
    });
    expectEach(true, {
      'quoted read only': answersIn(tools("${{ 'read_only' }}"), object),
    });
    const maybe = { ...tools(expression), ...answering(object) };
    for (const text of [object, '{"type":"object","properties":{}}'])
      expect(inputsOf(answersIn(maybe, text)).structured_output_schema).toBe(
        text,
      );
    const { fieldsWithPlan } = ASK_AN_AGENT_REFUSALS;
    for (const [before, permission_preset, refusal] of [
      [maybe, 'plan', fieldsWithPlan],
      [maybe, "${{ ' plan ' }}", fieldsWithPlan],
      [shouted, 'plan', fieldsWithPlan],
      [maybe, 'read_only', null],
      [maybe, "${{ 'read_only' }}", null],
      [maybe, '${{ inputs.other }}', null],
    ] as const)
      expect(problem(before, { permission_preset })).toBe(refusal);
    expect(problem(maybe, { notes: 'x' })).toBeNull();
    const text = inputsOf(
      setAskAnAgentResponse(answering(object), { kind: 'text' }),
    );
    expect(text).toEqual(answering(''));
    for (const inputs of [asks(), text]) {
      const planned = inputsOf(setAskAnAgentTools(inputs, 'plan', 'claude'));
      expect(planned).toEqual({ ...tools('plan'), ...answering('') });
      expect(() => runs(planned)).not.toThrow();
    }
    const blank = answering('   ');
    expect(readAskAnAgentSetup(blank).response.kind).toBe('text');
    expect(inputsOf(setAskAnAgentTools(blank, 'plan', 'claude'))).toEqual({
      ...blank,
      permission_preset: 'plan',
    });
  });

  it('keeps every response field required on Codex, however the schema is written', () => {
    const optional = JSON.stringify(
      {
        type: 'object',
        properties: { a: { type: 'string' }, b: { type: 'string' } },
        required: ['a'],
      },
      null,
      2,
    );
    const nested =
      '{ "type": "object", "properties": { "a": { "type": "object", "properties": { "x": { "type": "string" } } } }, "required": ["a"] }';
    const fields = [field('a'), field('b', false)];
    const answers = (
      inputs: WorkflowStepInputs,
      harness: AskAnAgentHarness,
      more = fields,
    ): AskAnAgentEdit =>
      setAskAnAgentResponse(inputs, { kind: 'fields', fields: more }, harness);
    const claude = inputsOf(answers(asks(), 'claude'));
    expect(askAnAgentOptionalFieldsSettable('codex')).toBe(false);
    expect(askAnAgentOptionalFieldsSettable('claude')).toBe(true);
    expectEach(false, {
      fields: answers(asks(), 'codex'),
      schema: answersIn(asks(), optional, 'codex'),
      'moved with fields': toCodex(claude),
      'moved with a schema': toCodex(answering(optional)),
      'moved with a nested one': toCodex(answering(nested)),
    });
    expectEach(true, {
      'already optional': answers(claude, 'codex', [...fields, field('c')]),
      'known at the run': toCodex(answering('${{ env.SCHEMA }}')),
    });
    expect(problem(claude, { model: CODEX_MODEL })).toBe(
      ASK_AN_AGENT_REFUSALS.optionalFieldsCodex,
    );
  });

  it('shows a schema as fields only when they write back the same text', () => {
    const written = writeAskAnAgentFields([
      field('2'),
      field('1', false),
      field('summary '),
    ]);
    const required: unknown = expect.arrayContaining(['2', 'summary ']);
    expect(parseStructuredSchema(written)).toEqual({
      type: 'object',
      additionalProperties: false,
      properties: {
        1: { type: 'string' },
        2: { type: 'string' },
        'summary ': { type: 'string' },
      },
      required,
    });
    const shipped = agentSteps
      .map(({ inputs }) => inputs)
      .filter(
        (inputs) => readAskAnAgentSetup(inputs).response.kind === 'fields',
      );
    expect(shipped.length).toBeGreaterThan(0);
    for (const inputs of [...shipped, answering(written)]) {
      const { response } = readAskAnAgentSetup(inputs);
      expect(
        response.kind === 'fields'
          ? writeAskAnAgentFields(response.fields)
          : '',
      ).toBe(inputs.structured_output_schema);
    }
    const plain = [field('plan'), field('score', false)];
    expect(readAskAnAgentFields(writeAskAnAgentFields(plain))).toEqual(plain);
    const many = Array.from({ length: 201 }, (_, index) => `f${String(index)}`);
    for (const schema of [
      JSON.stringify(JSON.parse(written), null, 2),
      '{"type":"object","properties":{"plan":{"type":"string","description":"The plan"}}}',
      '{"type":"object","properties":{"items":{"type":"array"}}}',
      '${{ env.REVIEW_SCHEMA }}',
      writeAskAnAgentFields(many.map((name) => field(name))),
    ])
      expect(readAskAnAgentSetup(answering(schema)).response.kind).toBe(
        'schema',
      );
    expectEach(false, {
      'blank name': answersWith(asks(), [' ']),
      'same name twice': answersWith(asks(), ['a', 'a']),
      'too many': answersWith(asks(), many),
    });
    expectEach(true, { most: answersWith(asks(), many.slice(0, 200)) });
    const empty = answering(writeAskAnAgentFields([]));
    expect(inputsOf(answersWith(asks(), []))).toEqual(asks());
    for (const inputs of [answering(written), empty])
      expect(inputsOf(answersWith(inputs, []))).toEqual(empty);
  });

  it('refuses a schema that cannot be read, and leaves expressions to the run', () => {
    const stored = answering(object);
    for (const text of [
      '${{ env.SCHEMA }}',
      '${{ env.A }} ${{ env.B }}',
      '${{ env.START }} "more": {"type":"string"} ${{ env.END }}',
      '{"type":"object","properties":${{ env.P }}}',
      '{"type":"object","properties":{${{ env.P }}}}',
      '{"type":${{ env.T }},"properties":{"a":{"type":"string"},${{ env.MORE }}}}',
      '{"type":"object"${{ env.EXTRA }}}',
      '{${{ env.LEADING }} "type":"object"}',
      '{"type":"object","properties":{"a":{"type":"string"}},"required":["a"${{ env.MORE }}]}',
      `{"type":"object","properties":{${'${{ env.M }},'.repeat(5)}\${{ env.M }}}}`,
    ])
      expect([text, answersIn(stored, text).ok]).toEqual([text, true]);
    expect(
      [
        object,
        '${{ env.A }} ${{ env.B }}',
        '{"type":"object","properties":{${{ env.P }}',
      ].map(askAnAgentSchemaCheckedAtRun),
    ).toEqual([false, true, true]);
    const started = Date.now();
    for (const text of [
      '{"type":',
      '[1, 2]',
      '"text"',
      '${{ env.REVIEW_SCHEMA',
      '${{ env.\nREVIEW_SCHEMA }}',
      '{"type":"object","properties":{${{ env.P',
      `{"a":${'${{ '.repeat(2000)}${' '.repeat(20000)}}`,
      '${{ a\n'.repeat(20000),
    ])
      expect([text.slice(0, 50), answersIn(stored, text).ok]).toEqual([
        text.slice(0, 50),
        false,
      ]);
    expect(Date.now() - started).toBeLessThan(3000);
    expectEach(false, {
      cleared: answersIn({ ...stored, permission_preset: expression }, '  '),
    });
  });

  it('refuses an edit another input or the environment would override', () => {
    const twice = asks({
      permission_preset: 'read_only',
      'permission-preset': 'dangerous_all',
    });
    expect(askAnAgentInputCollisions(twice, 'permission_preset')).toEqual([
      'permission-preset',
    ]);
    const dashed = asks({ 'structured-output-schema': object });
    const promptFile = asks({ 'prompt-file': 'prompt.md' });
    expectEach(false, {
      tools: setAskAnAgentTools(twice, 'plan', 'claude'),
      response: setAskAnAgentResponse(dashed, { kind: 'text' }),
      prompt: writeAskAnAgentPromptHere(promptFile, 'new'),
    });
    expect(
      problem(tools('read_only'), { 'Permission Preset': 'dangerous_all' }),
    ).toBe(ASK_AN_AGENT_REFUSALS.inputCollision);
    expect(askAnAgentPromptCollides(promptFile)).toBe(true);
    expect(askAnAgentPromptCollides(asks())).toBe(false);
    const inherited = askAnAgentRunnerVariable('prompt_file');
    expect(inherited).toBe('INPUT_PROMPT_FILE');
    for (const [inputs, environment, colliding] of [
      [dashed, [], ['structured-output-schema']],
      [asks(), [], []],
      [asks(), [inherited, 'HOME'], [inherited]],
      [asks({ model: 'm' }), [askAnAgentRunnerVariable('model')], []],
      [{ prompt_file: 'p.md' }, [askAnAgentRunnerVariable('prompt')], []],
      [asks(), ['INPUT_PERMISSION_PRESET', 'INPUT_PERSIST_SESSION'], []],
    ] as const)
      expect(askAnAgentCollidingInputs(inputs, environment)).toEqual(colliding);
    expect(
      askAnAgentCollidingInputs(asks({ model: 'gpt' }), [inherited], 'codex'),
    ).toEqual([]);
    const fallback = asks({ prompt_file: '${{ inputs.prompt_file }}' });
    expect(
      [
        inputsOf(writeAskAnAgentPromptHere(fallback)),
        setWorkflowStepInput(fallback, 'prompt_file', undefined),
      ].map((next) => askAnAgentExposesInherited(fallback, next, [inherited])),
    ).toEqual([false, true]);
  });

  it('reads the prompt from the file or the box, and switches in one edit', () => {
    const files = agentSteps
      .map(({ inputs }) => inputs)
      .filter((inputs) => readAskAnAgentSetup(inputs).promptSource === 'file');
    expect(files.length).toBeGreaterThan(0);
    expect(writeAskAnAgentPromptHere({ prompt_file: 'p.md' }).ok).toBe(false);
    for (const inputs of files) {
      const here = inputsOf(writeAskAnAgentPromptHere(inputs, 'Summarize.'));
      expect(here).toMatchObject({ prompt: 'Summarize.', prompt_file: '' });
      expect(readAskAnAgentSetup(here).promptSource).toBe('inline');
      const back = readAskAnAgentPromptFromFile(here, 'prompt.md');
      expect(back.prompt_file).toBe('prompt.md');
      expect(back).not.toHaveProperty('prompt');
      expect(readAskAnAgentSetup(back).promptSource).toBe('file');
    }
    expect(readAskAnAgentSetup(asks({ prompt_file: '  ' })).promptSource).toBe(
      'inline',
    );
    for (const [prompt_file, promptFileExpression] of [
      ['${{ inputs.directory }} ${{ inputs.file }}', true],
      ['prompts/${{ inputs.kind }}.md', false],
    ] as const)
      expect(readAskAnAgentSetup(asks({ prompt_file }))).toMatchObject({
        promptSource: 'file',
        promptFileExpression,
      });
    expect(
      askAnAgentEditedInputs(
        asks({ prompt_file: '${{ inputs.prompt_file }}' }),
      ).has('prompt'),
    ).toBe(true);
    const blank = [
      "${{ '' }}",
      '${{ null }}',
      "${{ ((' ')) }}",
      '${{ " " }} ${{ \'\' }}',
    ];
    expect(blank.filter(askAnAgentPromptFileResolvesBlank)).toEqual(blank);
    expect(
      ['prompt.md', '${{ inputs.f }}', "prompts/${{ '' }}.md"].filter(
        askAnAgentPromptFileResolvesBlank,
      ),
    ).toEqual([]);
  });

  it('leaves expressions and unknown values in More inputs, losing none', () => {
    const more = {
      model: '${{ fromJson(inputs.providers).model }}',
      thinking_effort: '${{ inputs.effort }}',
      permission_preset: 'readonly',
      max_turns: '12',
      fast_mode: 'yes',
      notes: 'kept',
    };
    const inputs = asks(more);
    const setup = readAskAnAgentSetup(inputs);
    for (const shown of [
      setup.model,
      setup.thinking,
      setup.tools,
      setup.maxTurns,
      setup.fastMode,
    ])
      expect(shown.kind).toBe('other');
    const edited = askAnAgentEditedInputs(inputs);
    expect(moreInputsOf(inputs, edited)).toEqual(more);
    expect(mergeMoreInputs(inputs, edited, { prompt: 'lost' })).toBeNull();
    expect(mergeMoreInputs(inputs, edited, { renamed: 'kept' })).toEqual(
      asks({ renamed: 'kept' }),
    );
    const numeric = { prompt: 42, prompt_file: 'p.md' };
    expect(moreInputsOf(numeric, askAnAgentEditedInputs(numeric))).toEqual({});
    const typing = asks({ model: '$' });
    expect(
      keepInMoreInputs(readAskAnAgentSetup(typing), typing, new Set(['model']))
        .model,
    ).toEqual({ kind: 'other', text: '$' });
    const opened = askAnAgentEditedInputs(asks({ model: 'sonnet' }));
    expect(opened.has('model')).toBe(true);
    expect(narrowEditedInputs(opened, inputs).has('model')).toBe(false);
    const odd = Object.fromEntries([
      ['prompt', 'Answer.'],
      ['__proto__', 'kept'],
    ]);
    const oddEdited = askAnAgentEditedInputs(odd);
    for (const next of [
      setWorkflowStepInput(odd, 'prompt', 'Changed.'),
      mergeMoreInputs(odd, oddEdited, moreInputsOf(odd, oddEdited)),
    ])
      expect(Object.keys(next ?? {})).toContain('__proto__');
    const conflicted = asks({
      model: '${{ inputs.model }}',
      permission_preset: '${{ inputs.permission_preset }}',
    });
    for (const [key, value] of [
      ['model', '${{ inputs.other_model }}'],
      ['model', '$'],
      ['permission_preset', expression],
    ] as const)
      expect(problem(conflicted, { [key]: value })).toBeNull();
  });

  it('reads a Tools preset only whole, keeps its spelling, and clears it', () => {
    const whole = ['none', 'plan', ' read_only ', expression];
    expect(whole.filter(isAskAnAgentPresetValue)).toEqual(whole);
    expect(
      ['', 'p', 'pla', '${{ inputs.'].filter(isAskAnAgentPresetValue),
    ).toEqual([]);
    const plan = tools(' plan ');
    expect(readAskAnAgentSetup(plan).tools).toEqual({
      kind: 'value',
      value: 'plan',
    });
    expect(inputsOf(setAskAnAgentTools(plan, 'plan', 'claude'))).toEqual(plan);
    expect(inputsOf(clearAskAnAgentTools(tools('read_only')))).toEqual(asks());
    expect(
      inputsOf(setAskAnAgentModel(asks(), '$cheap', 'unknown')).model,
    ).toBe('$cheap');
  });
});
