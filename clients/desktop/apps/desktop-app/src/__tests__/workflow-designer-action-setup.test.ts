import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { Pipeline, Step } from '@canopy/execution-engine/types/pipeline';
import {
  parseMaxTurns,
  parsePermissionPreset,
  parseStructuredSchema,
  parseThinkingEffort,
  validateStructuredOutputInputs,
} from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';
import { normalizePipeline } from '@canopy/pipeline-interop/normalize-pipeline';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import { validatePauseInputRequest } from '@canopy/pipeline-interop/pause-input-validation';
import {
  ACTION_SETUP_SPECS,
  CHECK_QUALITY_SETUP,
  EMPTY_REQUEST_INPUT_ROW,
  REQUEST_INPUT_SETUP,
  RUN_WORKFLOW_SETUP,
  SEND_WEB_REQUEST_SETUP,
  readRequestInputRows,
  isJsonInputValue,
  ownInput,
  readWorkflowInputs,
  requestInputRowProblems,
  setWorkflowInputValue,
  writeRequestInputRows,
  workflowInputEmptyOverride,
  workflowInputValueFits,
  workflowInputsNeedJson,
  writeWorkflowInputs,
  actionSetupEditedInputs,
  actionSetupMoreInputs,
  builtinActionId,
  readActionSetupRecord,
  readActionSetupValue,
  scriptWorkingDirectoryProblem,
  setActionSetupField,
  setScriptSetupField,
  workflowSetupLayout,
  writeActionSetupRecord,
  type ActionSetupEdit,
  type ActionSetupField,
  type ActionSetupSpec,
  type WorkflowStepInputs,
  readStartChatMessageFromFile,
  readStartChatSetup,
  setStartChatLiteral,
  setStartChatRunIn,
  setStartChatTarget,
  setStartChatTask,
  startChatEditedInputs,
  startChatMoreInputs,
  startChatSettingsConflict,
  writeStartChatMessageHere,
  START_CHAT_REFUSALS,
  type StartChatEdit,
  ASK_AN_AGENT_INPUTS,
  askAnAgentEditedInputs,
  askAnAgentFastModeSettable,
  ASK_AN_AGENT_REFUSALS,
  askAnAgentCollidingInputs,
  askAnAgentExposesInherited,
  askAnAgentInputCollisions,
  askAnAgentRunnerVariable,
  askAnAgentOptionalFieldsSettable,
  askAnAgentPromptCollides,
  askAnAgentPromptFileResolvesBlank,
  askAnAgentSchemaCheckedAtRun,
  isAskAnAgentPresetValue,
  askAnAgentMaxTurnsSettable,
  askAnAgentInputsProblem,
  clearAskAnAgentTools,
  keepInMoreInputs,
  mergeMoreInputs,
  narrowEditedInputs,
  moreInputsOf,
  readAskAnAgentFields,
  readAskAnAgentPromptFromFile,
  readAskAnAgentSetup,
  sameWorkflowStepInputs,
  setAskAnAgentModel,
  setAskAnAgentResponse,
  setAskAnAgentTools,
  setWorkflowStepInput,
  writeAskAnAgentFields,
  writeAskAnAgentPromptHere,
  type AskAnAgentEdit,
  type AskAnAgentHarness,
  type WorkflowStepInputValue,
} from '@canopy/ui-app/workflows';
import {
  buildStepTargetFromForm,
  readStepTargetForm,
  withStepTarget,
} from '@/lib/pipelineStepTarget';
import {
  initClaudeModels,
  initCodexModels,
} from '@canopy/execution-engine/model-catalog';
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
  parseBotScheduleHold,
  type BotScheduleSource,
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
import { tmpdir } from 'node:os';
import { parseSendAgentMessageInputs } from '@canopy/execution-engine/pipelines/host-send-agent-message';
import { runHostAction } from '@canopy/execution-engine/node/pipelines/executor/host-action-runner';

const ROOT = resolve(__dirname, '../../../..');
const CORPUS_DIRS = [
  'packages/desktop-shared/resources/pipelines',
  'example-pipelines',
];

/** Brand tokens rendered as for the canopy brand, as the corpus golden does. */
function renderBrandTokens(text: string): string {
  return text
    .replaceAll('{{BRAND_EXPRESSION_ROOT}}', 'canopy')
    .replaceAll('{{BRAND_REPORT_ACTION_ID}}', 'pipeline-report')
    .replaceAll('{{BRAND_OUTPUT_VARIABLE_NAME}}', 'brandOutput')
    .replace(/\{\{BRAND_[A-Z_]+\}\}/g, 'BRAND');
}

interface CorpusStep {
  readonly name: string;
  readonly pipeline: Pipeline;
  readonly step: Step;
}

const corpusSteps: CorpusStep[] = CORPUS_DIRS.flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
    .flatMap((file) => {
      const pipeline = parsePipelineText(
        renderBrandTokens(readFileSync(join(ROOT, dir, file), 'utf8')),
      );
      return Object.entries(pipeline.jobs).flatMap(([jobId, job]) =>
        job.steps.map((step, index) => ({
          name: `${dir}/${file} ${jobId}[${String(index)}]`,
          pipeline,
          step,
        })),
      );
    }),
);

function specOf(step: Step): ActionSetupSpec | null {
  if (step.uses === undefined) return null;
  const action = builtinActionId(step.uses);
  return ACTION_SETUP_SPECS.find((spec) => spec.action === action) ?? null;
}

function inputsOf(edit: ActionSetupEdit): WorkflowStepInputs {
  if (!edit.ok) throw new Error(edit.reason);
  return edit.inputs;
}

function fieldOf(spec: ActionSetupSpec, key: string): ActionSetupField {
  const field = spec.fields.find((candidate) => candidate.key === key);
  if (field === undefined) throw new Error(`no field ${key}`);
  return field;
}

/** A value of the field's own kind, different from `current`. */
function otherValue(field: ActionSetupField, current: string): string {
  switch (field.kind) {
    case 'select':
      return (
        field.options.find((option) => option.value !== current)?.value ?? ''
      );
    case 'thinking':
      return field.levels.find((level) => level !== current) ?? '';
    case 'integer':
      return current === '7' ? '8' : '7';
    case 'slider':
      return current === '55' ? '56' : '55';
    case 'record':
      return writeActionSetupRecord([['X-Golden', 'yes']]) ?? '';
    case 'input-rows':
      return '[{"key":"golden","label":"Golden","type":"string"}]';
    case 'workflow':
      return current === 'golden.yaml' ? 'other.yaml' : 'golden.yaml';
    case 'workflow-inputs':
      return '{"golden":"yes"}';
    default:
      return current === 'golden value' ? 'other value' : 'golden value';
  }
}

const scriptPipeline = (step: string): string => `name: Script
on:
  dispatch: {}
jobs:
  build:
    steps:
${step}`;

describe('Workflow designer: Setup for plain-value actions (CAN-7836 phase 05)', () => {
  it('draws the action form for each spec’s action', () => {
    for (const spec of ACTION_SETUP_SPECS)
      expect(workflowSetupLayout(`builtin/${spec.action}`)).toBe('action-form');
  });

  it('finds the corpus steps these layouts open', () => {
    expect(corpusSteps.some(({ step }) => specOf(step) !== null)).toBe(true);
  });

  it('writes back every corpus step’s inputs unchanged', () => {
    for (const { name, step } of corpusSteps) {
      const spec = specOf(step);
      if (spec === null) continue;
      const inputs = step.with ?? {};
      for (const field of spec.fields) {
        const value = readActionSetupValue(field, inputs);
        if (value.kind !== 'value') continue;
        expect([
          name,
          inputsOf(setActionSetupField(field, inputs, value.text)),
        ]).toEqual([name, inputs]);
      }
    }
  });

  it('writes only the input each field owns, keeping every other in place', () => {
    for (const { name, step } of corpusSteps) {
      const spec = specOf(step);
      if (spec === null) continue;
      const inputs = step.with ?? {};
      const edited = actionSetupEditedInputs(spec, inputs);
      for (const field of spec.fields) {
        if (!edited.has(field.key)) continue;
        const value = readActionSetupValue(field, inputs);
        const current = value.kind === 'value' ? value.text : '';
        const next = inputsOf(
          setActionSetupField(field, inputs, otherValue(field, current)),
        );
        const changed = Object.keys({ ...inputs, ...next }).filter(
          (key) => inputs[key] !== next[key],
        );
        expect([name, field.key, changed]).toEqual([
          name,
          field.key,
          [field.key],
        ]);
      }
    }
  });

  it('keeps expressions and values no field can show in More inputs', () => {
    const inputs = {
      url: 'https://example.com',
      method: '${{ inputs.method }}',
      headers: '{ "a": "b" }',
      timeout_seconds: '2.5',
      body_file: 'body.json',
    };
    const edited = actionSetupEditedInputs(SEND_WEB_REQUEST_SETUP, inputs);
    expect(Object.keys(actionSetupMoreInputs(inputs, edited)).sort()).toEqual([
      'body_file',
      'headers',
      'method',
      'timeout_seconds',
    ]);
  });

  it('writes only values the actions take', () => {
    const http = (key: string): ActionSetupField =>
      fieldOf(SEND_WEB_REQUEST_SETUP, key);
    const base = { url: 'https://example.com' };
    // The URL is required.
    expect(setActionSetupField(http('url'), base, ' ').ok).toBe(false);
    // Timeouts and retries are non-negative whole numbers.
    expect(setActionSetupField(http('timeout_seconds'), base, '-1').ok).toBe(
      false,
    );
    expect(setActionSetupField(http('retries'), base, '1.5').ok).toBe(false);
    expect(
      inputsOf(setActionSetupField(http('retries'), base, '3')).retries,
    ).toBe('3');
    // Expected status: codes and inclusive ranges.
    expect(
      setActionSetupField(http('expected_status'), base, '200, 201-204').ok,
    ).toBe(true);
    expect(
      setActionSetupField(http('expected_status'), base, '299-200').ok,
    ).toBe(false);
    expect(setActionSetupField(http('expected_status'), base, 'ok').ok).toBe(
      false,
    );
    // Headers are a JSON object of strings, rows only when they write it back.
    const headers = writeActionSetupRecord([['Accept', 'application/json']]);
    expect(headers).toBe('{"Accept":"application/json"}');
    expect(readActionSetupRecord(headers ?? '')).toEqual([
      ['Accept', 'application/json'],
    ]);
    expect(readActionSetupRecord('{"a":1}')).toBeNull();
    // A passing score is a whole number from 0 to 100.
    const threshold = fieldOf(CHECK_QUALITY_SETUP, 'threshold');
    expect(setActionSetupField(threshold, {}, '101').ok).toBe(false);
    expect(inputsOf(setActionSetupField(threshold, {}, '90')).threshold).toBe(
      '90',
    );
  });

  it('writes a script step’s fields as the executor reads them', () => {
    const step: Step = { run: 'echo hi', shell: 'bash' };
    // An emptied script stays a script.
    expect(setScriptSetupField(step, 'run', '')).toEqual({
      run: '',
      shell: 'bash',
    });
    expect(setScriptSetupField(step, 'shell', undefined)).toEqual({
      run: 'echo hi',
    });
    const relative = setScriptSetupField(
      step,
      'working_directory',
      'packages/core',
    );
    expect(scriptWorkingDirectoryProblem('packages/core')).toBeNull();
    const normalized = (yaml: string): unknown =>
      normalizePipeline(parsePipelineText(yaml));
    expect(() =>
      normalized(
        scriptPipeline(
          `      - run: echo hi\n        working_directory: ${relative.working_directory ?? ''}\n`,
        ),
      ),
    ).not.toThrow();
    // An absolute one the executor refuses is refused here too.
    expect(scriptWorkingDirectoryProblem('/tmp')).not.toBeNull();
    expect(() =>
      normalized(
        scriptPipeline(
          '      - run: echo hi\n        working_directory: /tmp\n',
        ),
      ),
    ).toThrow();
    expect(scriptWorkingDirectoryProblem('C:relative')).not.toBeNull();
  });

  it('reads Ask for input’s fields as rows that write them back as the executor takes them', () => {
    let seen = 0;
    let seenChoices = 0;
    for (const { name, step } of corpusSteps) {
      if (specOf(step) !== REQUEST_INPUT_SETUP) continue;
      const fields = step.with?.fields;
      if (typeof fields !== 'string') continue;
      const rows = readRequestInputRows(fields);
      if (rows === null) continue;
      seen += 1;
      if (rows.some((row) => row.type === 'choice' && row.optionsText !== ''))
        seenChoices += 1;
      const written = writeRequestInputRows(rows) ?? '[]';
      expect([name, JSON.parse(written)]).toEqual([name, JSON.parse(fields)]);
      const parsed: unknown = JSON.parse(written);
      expect(validatePauseInputRequest({ fields: parsed })).toBeDefined();
    }
    expect(seen).toBeGreaterThan(0);
    // The corpus's choice rows (example-pipelines' approval steps) are read,
    // so a reader that stops showing choices fails here.
    expect(seenChoices).toBeGreaterThan(0);
    const approval =
      '[{"key":"decision","label":"Decision","type":"choice","options":["approve","revise"],"required":true}]';
    const approvalRows = readRequestInputRows(approval);
    expect(approvalRows?.[0]?.optionsText).toBe('approve\nrevise');
    expect(
      JSON.parse(writeRequestInputRows(approvalRows ?? []) ?? '[]'),
    ).toEqual(JSON.parse(approval));
  });

  it('refuses the rows the executor refuses', () => {
    const row = { ...EMPTY_REQUEST_INPUT_ROW, key: 'ok', label: 'OK' };
    const cases = [
      { ...row, key: 'a b' },
      { ...row, key: '1a' },
      { ...row, label: ' ' },
      { ...row, type: 'choice' as const },
      {
        ...row,
        type: 'choice' as const,
        optionsText: 'a\nb',
        defaultText: 'c',
      },
      { ...row, type: 'number' as const, minText: '5', maxText: '1' },
      { ...row, type: 'number' as const, defaultText: 'x' },
    ];
    for (const refused of cases) {
      expect(requestInputRowProblems([refused])[0]).not.toBeNull();
      const parsed: unknown = JSON.parse(
        writeRequestInputRows([refused]) ?? '[]',
      );
      expect(validatePauseInputRequest({ fields: parsed })).toBeUndefined();
    }
    expect(requestInputRowProblems([row, row])[1]).not.toBeNull();
    // Choices left on a row that's no longer a choice don't count.
    expect(
      requestInputRowProblems([
        { ...row, optionsText: 'a\n${{ inputs.x }}' },
      ])[0],
    ).toBeNull();
    // A choice of only spaces can't be answered (an answer of spaces is
    // missing), so it's refused, though the request check takes it.
    const spaced = {
      ...row,
      type: 'choice' as const,
      optionsText: 'a\n  ',
      required: true,
    };
    expect(requestInputRowProblems([spaced])[0]).not.toBeNull();
    // A number default outside its bounds couldn't be submitted.
    const bounded = {
      ...row,
      type: 'number' as const,
      minText: '1',
      maxText: '5',
    };
    expect(
      requestInputRowProblems([{ ...bounded, defaultText: '0' }])[0],
    ).not.toBeNull();
    expect(
      requestInputRowProblems([{ ...bounded, defaultText: '6' }])[0],
    ).not.toBeNull();
    expect(
      requestInputRowProblems([{ ...bounded, defaultText: '3' }])[0],
    ).toBeNull();
    // A whole number past 2^53 would be stored rounded, so it's refused
    // and nothing rounded is written.
    for (const unsafe of [
      { ...row, type: 'number' as const, defaultText: '9007199254740993' },
      { ...row, type: 'number' as const, minText: '9007199254740993' },
    ]) {
      expect(requestInputRowProblems([unsafe])[0]).not.toBeNull();
      expect(writeRequestInputRows([unsafe])).not.toContain('9007199254740992');
    }
    const kept = [
      row,
      {
        ...row,
        key: 'n',
        type: 'number' as const,
        minText: '1',
        maxText: '5',
        defaultText: '2',
      },
      {
        ...row,
        key: 'c',
        type: 'choice' as const,
        optionsText: 'a\nb',
        defaultText: 'b',
      },
      {
        ...row,
        key: 'b',
        type: 'boolean' as const,
        defaultText: 'true',
        required: true,
      },
      { ...row, key: 's', multiline: true, description: 'More' },
    ];
    expect(
      requestInputRowProblems(kept).every((problem) => problem === null),
    ).toBe(true);
    const parsed: unknown = JSON.parse(writeRequestInputRows(kept) ?? '[]');
    expect(validatePauseInputRequest({ fields: parsed })?.fields).toHaveLength(
      5,
    );
    // Rows show only what they write back.
    expect(
      readRequestInputRows(
        '[{"key":"a","label":"A","type":"string","required":false}]',
      ),
    ).toBeNull();
    expect(
      readRequestInputRows(
        '[{"key":"a","label":"A","type":"string","options":["x"]}]',
      ),
    ).toBeNull();
    expect(
      readRequestInputRows('[{"type":"string","label":"A","key":"a"}]'),
    ).not.toBeNull();
    // Deep nesting in a property rows don't keep is held, never walked.
    const deep = '['.repeat(4000) + ']'.repeat(4000);
    expect(
      readRequestInputRows(
        `[{"key":"a","label":"A","type":"string","x":${deep}}]`,
      ),
    ).toBeNull();
    // So is deep nesting where a scalar belongs.
    expect(
      readRequestInputRows(
        `[{"key":"a","label":"A","type":"string","required":${deep}}]`,
      ),
    ).toBeNull();
    // A choice with a carriage return is held: edited, the box would split it.
    expect(
      readRequestInputRows(
        '[{"key":"a","label":"A","type":"choice","options":["x\\ry","z"]}]',
      ),
    ).toBeNull();
    // Choices that aren't text are held, never read.
    expect(
      readRequestInputRows(
        '[{"key":"a","label":"A","type":"choice","options":[{"toString":1}]}]',
      ),
    ).toBeNull();
  });

  it('sets one declared workflow input, keeping every other in place', () => {
    for (const { name, step } of corpusSteps) {
      if (specOf(step) !== RUN_WORKFLOW_SETUP) continue;
      const stored = step.with?.inputs;
      const values = readWorkflowInputs(
        stored === undefined ? undefined : String(stored),
      );
      if (values === null) continue;
      const next = setWorkflowInputValue(
        values,
        { name: 'golden_input', type: 'string' },
        'yes',
      );
      expect([name, next]).toEqual([name, { ...values, golden_input: 'yes' }]);
      expect(Object.keys(next ?? {}).slice(0, -1)).toEqual(Object.keys(values));
    }
    const values = { a: 'x', count: 2, flag: true };
    expect(
      writeWorkflowInputs(
        setWorkflowInputValue(values, { name: 'count', type: 'number' }, '3') ??
          {},
      ),
    ).toBe('{"a":"x","count":3,"flag":true}');
    expect(
      setWorkflowInputValue(values, { name: 'count', type: 'number' }, ''),
    ).toEqual({ a: 'x', flag: true });
    // An expression inside the object, or one that isn't one, is held.
    expect(readWorkflowInputs('{"a":"${{ inputs.a }}"}')).toBeNull();
    // No name is lost through an edit, `__proto__` included.
    const proto = readWorkflowInputs('{"__proto__":"x","b":"y"}') ?? {};
    expect(
      writeWorkflowInputs(
        setWorkflowInputValue(proto, { name: 'b', type: 'string' }, 'z') ?? {},
      ),
    ).toBe('{"__proto__":"x","b":"z"}');
    // A stored value is shown when the executor reads it for the input's
    // type, as text: "true" for true or false, "3" for a number.
    expect(workflowInputValueFits({ name: 'b', type: 'boolean' }, 'true')).toBe(
      true,
    );
    expect(workflowInputValueFits({ name: 'n', type: 'number' }, '3')).toBe(
      true,
    );
    expect(workflowInputValueFits({ name: 'n', type: 'number' }, 'x')).toBe(
      false,
    );
    // Blank JSON doesn't parse, so the executor refuses it: not the default.
    expect(
      workflowInputValueFits(
        { name: 'cfg', type: 'json', defaultText: '{}' },
        '',
      ),
    ).toBe(false);
    // Text with a carriage return, which a text box can't keep, is edited
    // in the inputs JSON, whose text keeps it as `\r`.
    const crlf = JSON.stringify({ branch: 'a\r\nb', n: 1 });
    expect(workflowInputsNeedJson(crlf)).toBe(true);
    expect(readWorkflowInputs(crlf)).toEqual({ branch: 'a\r\nb', n: 1 });
    expect(workflowInputsNeedJson('{"branch":"a\\nb"}')).toBe(false);
    // An empty choice is no option: the child refuses it, not the default.
    expect(
      workflowInputValueFits(
        {
          name: 'mode',
          type: 'choice',
          options: ['fast'],
          defaultText: 'fast',
        },
        '',
      ),
    ).toBe(false);
    // A model alias matches the model its choice names, as the executor
    // resolves it.
    expect(
      workflowInputValueFits(
        {
          name: 'model',
          type: 'choice',
          options: ['sonnet'],
          resolveChoice: (text) => (text === '$cheap' ? 'sonnet' : text),
        },
        '$cheap',
      ),
    ).toBe(true);
    // Stored empty text is a value the child gets, not the default.
    const branch = {
      name: 'branch',
      type: 'string' as const,
      defaultText: 'main',
    };
    const emptied = readWorkflowInputs('{"branch":""}') ?? {};
    expect(
      workflowInputEmptyOverride(branch, ownInput(emptied, 'branch')),
    ).toBe(true);
    expect(workflowInputEmptyOverride(branch, undefined)).toBe(false);
    // Only an input's own value is read, whatever its name.
    expect(ownInput({}, 'toString')).toBeUndefined();
    expect(
      ownInput(readWorkflowInputs('{"toString":"x"}') ?? {}, 'toString'),
    ).toBe('x');
    // Any spelling the executor reads as a finite number is written as it.
    expect(
      setWorkflowInputValue({}, { name: 'n', type: 'number' }, '2.50'),
    ).toEqual({ n: 2.5 });
    expect(
      setWorkflowInputValue({}, { name: 'n', type: 'number' }, '1e3'),
    ).toEqual({ n: 1000 });
    expect(
      setWorkflowInputValue({}, { name: 'n', type: 'number' }, '1e'),
    ).toBeNull();
    // A whole number past 2^53 isn't written: it couldn't be read back.
    expect(
      setWorkflowInputValue(
        {},
        { name: 'n', type: 'number' },
        '9007199254740992',
      ),
    ).toBeNull();
    // A choice is kept as chosen, spaces and all.
    expect(
      setWorkflowInputValue(
        {},
        { name: 'c', type: 'choice', options: [' ', 'a'] },
        ' ',
      ),
    ).toEqual({ c: ' ' });
    // A JSON input takes what the executor takes.
    expect(isJsonInputValue(JSON.parse('{"a":[1,2,{"b":null}]}'))).toBe(true);
    expect(isJsonInputValue(JSON.parse('1e400'))).toBe(false);
    // A number JSON can't write back as it read stays as written.
    expect(readWorkflowInputs('{"n":1e400}')).toBeNull();
    expect(readWorkflowInputs('{"n":12345678901234567890}')).toBeNull();
    // Escaped, it reads as literal text, but written back it would be live.
    expect(readWorkflowInputs('{"a":"\\u0024{{ inputs.a }}"}')).toBeNull();
    expect(readWorkflowInputs('[1]')).toBeNull();
    expect(readWorkflowInputs('{"a":{"b":1}}')).toBeNull();
  });

  it('writes where a workflow runs as the step’s target alone', () => {
    // Through the write Setup makes (withStepTarget, with the form's target),
    // on corpus steps and on one with both inputs and a target.
    const steps: { readonly name: string; readonly step: Step }[] = [
      ...corpusSteps.filter(({ step }) => specOf(step) === RUN_WORKFLOW_SETUP),
      {
        name: 'inputs and a target',
        step: {
          uses: 'builtin/run-pipeline',
          with: { pipeline: 'deploy', inputs: '{"a":"b"}' },
          target: { scope: 'directory', path: 'sub' },
        },
      },
    ];
    for (const { name, step } of steps) {
      const form = readStepTargetForm(step.target);
      if (step.target !== undefined)
        expect([name, buildStepTargetFromForm(form)]).toEqual([
          name,
          step.target,
        ]);
      const target = buildStepTargetFromForm({ ...form, scope: 'global' });
      const moved = withStepTarget(step, target);
      expect([name, moved.target]).toEqual([name, { scope: 'global' }]);
      expect([name, moved.with]).toEqual([name, step.with]);
      const changed = Object.keys({ ...step, ...moved }).filter(
        (key) =>
          JSON.stringify(Reflect.get(step, key)) !==
          JSON.stringify(Reflect.get(moved, key)),
      );
      expect([name, changed]).toEqual([name, ['target']]);
    }
  });
});

describe('Run another workflow problems held at save (CAN-7836 phase 05b)', () => {
  it('derives each problem from the step, and the save holds a step with any', async () => {
    const worktreeOnly = ['worktree'] as const;
    // A typed-in cwd beside a typed-in directory path; an expression is
    // checked once filled in.
    expect(
      runWorkflowStepProblems(
        { cwd: 'pkg' },
        { scope: 'directory', path: 'sub' },
        null,
      ).cwdAndPath,
    ).not.toBeNull();
    // Only a complete one-line `${{ }}` is filled in: an unfinished one,
    // or text beside one, is set however the step runs.
    for (const path of ['sub/${{', 'sub/${{ inputs.dir }}']) {
      expect(
        runWorkflowStepProblems(
          { cwd: 'pkg' },
          { scope: 'directory', path },
          null,
        ).cwdAndPath,
      ).not.toBeNull();
    }
    // The executor reads any value as its text, so `false` is a cwd too.
    expect(
      runWorkflowStepProblems(
        { cwd: false },
        { scope: 'directory', path: 'sub' },
        null,
      ).cwdAndPath,
    ).not.toBeNull();
    expect(
      runWorkflowStepProblems(
        { cwd: '${{ inputs.dir }}' },
        { scope: 'directory', path: 'sub' },
        null,
      ).cwdAndPath,
    ).toBeNull();
    // A child's scopes against an explicit target; Inherit, and scopes not
    // read, aren't known here.
    const both = runWorkflowStepProblems(
      { cwd: 'pkg' },
      { scope: 'directory', path: 'sub' },
      worktreeOnly,
    );
    expect(both.scope).not.toBeNull();
    expect(both.cwdAndPath).not.toBeNull();
    expect(
      runWorkflowStepProblems({}, { scope: 'inherit' }, worktreeOnly).scope,
    ).toBeNull();
    expect(
      runWorkflowStepProblems({}, { scope: 'global' }, null).scope,
    ).toBeNull();
    const step: Step = {
      uses: 'builtin/run-pipeline',
      with: { pipeline: 'wt' },
      target: { scope: 'global' },
    };
    const pipeline: Pipeline = {
      name: 'p',
      on: {},
      jobs: { a: { steps: [{ run: 'ls' }, step] } },
    };
    // The save reads the child again, so a child changed under the same
    // ID is checked as it is now; one Setup didn't list is unknown.
    let child: Pipeline = {
      name: 'wt',
      scope: 'worktree',
      on: { workflow: { inputs: { branch: { type: 'string' } } } },
      jobs: { a: { steps: [{ run: 'ls' }] } },
    };
    const read = (): Promise<Pipeline | null> => Promise.resolve(child);
    expect(await firstRunWorkflowProblem(pipeline, read)).toBeNull();
    rememberListedChild(step, 'wt');
    expect(await firstRunWorkflowProblem(pipeline, read)).toMatchObject({
      jobId: 'a',
      stepIndex: 1,
    });
    child = { ...child, scope: 'global' };
    expect(await firstRunWorkflowProblem(pipeline, read)).toBeNull();
    // An input the child no longer declares is refused by the run.
    step.with = { pipeline: 'wt', inputs: '{"branch":"main","gone":"x"}' };
    expect((await firstRunWorkflowProblem(pipeline, read))?.message).toContain(
      'gone',
    );
    step.with = { pipeline: 'wt', inputs: '{"branch":"main"}' };
    expect(await firstRunWorkflowProblem(pipeline, read)).toBeNull();
    child = { ...child, scope: 'worktree' };
    rememberListedChild(step, null);
    expect(await firstRunWorkflowProblem(pipeline, read)).toBeNull();
  });
});

describe('Run another workflow inputs by the triggers that reach the step (CAN-7836 phase 05b)', () => {
  it('takes an input only the trigger reaching the step declares', async () => {
    const child: Pipeline = {
      name: 'child',
      on: {
        dispatch: { inputs: { run_only: { type: 'string' } } },
        plan_ready: { inputs: { plan_only: { type: 'string' } } },
      },
      jobs: { a: { steps: [{ run: 'ls' }] } },
    };
    const read = (): Promise<Pipeline | null> => Promise.resolve(child);
    const step: Step = {
      uses: 'builtin/run-pipeline',
      if: "canopy.event_name == 'plan_ready'",
      with: { pipeline: 'child', inputs: '{"plan_only":"x"}' },
    };
    rememberListedChild(step, 'child');
    const pipeline: Pipeline = {
      name: 'p',
      on: { dispatch: {}, plan_ready: {} },
      jobs: { j: { steps: [step] } },
    };
    expect(await firstRunWorkflowProblem(pipeline, read)).toBeNull();
    step.with = { pipeline: 'child', inputs: '{"run_only":"x"}' };
    expect((await firstRunWorkflowProblem(pipeline, read))?.message).toContain(
      'run_only',
    );
    // Taken whole by one trigger, or refused: a name only another trigger
    // declares is refused on that run.
    delete step.if;
    step.with = {
      pipeline: 'child',
      inputs: '{"plan_only":"x","run_only":"y"}',
    };
    expect(await firstRunWorkflowProblem(pipeline, read)).not.toBeNull();
    // A step no trigger reaches is the run's to check.
    step.if = "canopy.event_name == 'task_ready'";
    expect(await firstRunWorkflowProblem(pipeline, read)).toBeNull();
  });
});

describe('Split Setup refuses a model the router refuses (CAN-7836 phase 06)', () => {
  it('refuses a Codex model beside an authored none preset, as the step runner does', () => {
    initCodexModels([{ id: 'gpt-5', label: 'Codex' }]);
    expect(
      routerModelProblem({}, { permission_preset: 'none' }, 'gpt-5'),
    ).not.toBeNull();
    // Only an authored none: a defaulted or other preset runs read-only.
    expect(routerModelProblem({}, {}, 'gpt-5')).toBeNull();
    expect(
      routerModelProblem({}, { permission_preset: 'read_only' }, 'gpt-5'),
    ).toBeNull();
    // Claude turns honor none.
    expect(
      routerModelProblem({}, { permission_preset: 'none' }, 'sonnet'),
    ).toBeNull();
  });
});

describe('Trigger Setup: the cron presets round-trip (CAN-7836 phase 07)', () => {
  it('writes every preset as cron text that reads back as the same preset', () => {
    const presets: CronPreset[] = [
      { kind: 'hourly', minute: 0 },
      { kind: 'hourly', minute: 45 },
      { kind: 'daily', hour: 9, minute: 0 },
      { kind: 'daily', hour: 23, minute: 30 },
      { kind: 'weekly', days: [1, 2, 3, 4, 5], hour: 9, minute: 0 },
      { kind: 'weekly', days: [0, 6], hour: 10, minute: 15 },
      { kind: 'weekly', days: [3], hour: 0, minute: 0 },
      { kind: 'monthly', day: 1, hour: 9, minute: 0 },
      { kind: 'monthly', day: 31, hour: 18, minute: 45 },
    ];
    for (const preset of presets) {
      const text = writeCronPreset(preset);
      expect(text).not.toBeNull();
      expect(readCronPreset(text ?? '')).toEqual(preset);
      expect(writeCronPreset(readCronPreset(text ?? ''))).toBe(text);
    }
    // The default new schedule is a weekly preset.
    expect(readCronPreset('0 9 * * 1-5')).toEqual({
      kind: 'weekly',
      days: [1, 2, 3, 4, 5],
      hour: 9,
      minute: 0,
    });
  });

  it('opens any other cron as Custom, with its text unchanged', () => {
    for (const text of [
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
      expect(readCronPreset(text)).toEqual({
        kind: 'custom',
        expression: text,
      });
  });
});

/**
 * CAN-10509: the rows a Bot's Schedules tab shows, on the desktop and on the
 * Portal, read from real stored schedules at read time.
 */
describe('Bot schedule rows (CAN-10509)', () => {
  const now = new Date('2026-12-18T09:00:00.000Z');
  const later = '2026-12-19T09:00:00.000Z';
  const earlier = '2026-12-17T09:00:00.000Z';

  // A compile-time check: desktop's stored record is the rows' input, so a
  // trigger kind or field type added there breaks this build.
  const desktopRecordsFit: ScheduledActivity extends BotScheduleSource
    ? true
    : false = true;

  /** A value as stored, which this build's types may not name. */
  function asStored<T>(json: string): T {
    const value: unknown = JSON.parse(json);
    return value as T;
  }

  function activity(
    fields: Partial<ScheduledActivity> = {},
  ): ScheduledActivity {
    return {
      version: 1,
      id: 'routine-1',
      name: 'Morning summary',
      enabled: true,
      schedule: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'local' },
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
    };
  }

  it('reads a Bot routine, its status, next run and last result', () => {
    expect(desktopRecordsFit).toBe(true);
    expect(
      botScheduleRow(
        activity({
          lastResult: {
            status: 'failure',
            completedAt: earlier,
            message: 'SECRET-MESSAGE',
          },
        }),
        now,
      ),
    ).toEqual({
      id: 'routine-1',
      name: 'Morning summary',
      kind: 'chat',
      schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
      status: { kind: 'on' },
      nextRunAt: later,
      lastResult: { status: 'failure', completedAt: earlier },
      local: true,
      switchable: true,
    });
    // Off: no next run; main's own reason shows.
    const off = botScheduleRow(
      activity({ enabled: false, disabledReason: 'Its Bot was deleted.' }),
      now,
    );
    expect(off).toMatchObject({
      status: { kind: 'off', reason: 'Its Bot was deleted.' },
      switchable: true,
    });
    expect(off).not.toHaveProperty('nextRunAt');
    // A prediction already in the past, or not a time, is left out.
    for (const nextRunAt of [earlier, 'tomorrow'])
      expect(botScheduleRow(activity({ nextRunAt }), now).nextRunAt).toBe(
        undefined,
      );
    // Waiting only while the wait is for the run that is next.
    const usageLimitWait = {
      provider: 'claude' as const,
      scheduledFor: later,
      since: earlier,
    };
    expect(botScheduleRow(activity({ usageLimitWait }), now).status).toEqual({
      kind: 'waiting-for-usage-limit',
    });
    expect(
      botScheduleRow(
        activity({
          usageLimitWait: { ...usageLimitWait, scheduledFor: earlier },
        }),
        now,
      ).status,
    ).toEqual({ kind: 'on' });
    // An unknown run status shows no last result rather than a wrong one.
    expect(
      botScheduleRow(
        activity({
          lastResult: asStored('{"status":"later","completedAt":"x"}'),
        }),
        now,
      ).lastResult,
    ).toBe(undefined);
  });

  it('holds every held routine, naming only the holds it knows', () => {
    expect(parseBotScheduleHold(undefined)).toBe(null);
    expect(parseBotScheduleHold('shared-bot')).toBe('shared-bot');
    expect(parseBotScheduleHold('bot-template')).toBe('bot-template');
    expect(parseBotScheduleHold('')).toBe('other');
    expect(parseBotScheduleHold('from-the-future')).toBe('other');
    // A stored string desktop's type doesn't name yet still holds.
    const stored = asStored<ScheduledActivity[]>(
      JSON.stringify(
        ['shared-bot', 'bot-template', 'from-the-future'].map(
          (hold, index) => ({
            ...activity({ id: `held-${index}`, enabled: index === 2 }),
            reviewHold: hold,
          }),
        ),
      ),
    );
    expect(stored.map((record) => botScheduleRow(record, now))).toMatchObject([
      { status: { kind: 'held', hold: 'shared-bot' }, switchable: false },
      { status: { kind: 'held', hold: 'bot-template' }, switchable: false },
      { status: { kind: 'held', hold: 'other' }, switchable: false },
    ]);
    expect(
      stored.map((record) => botScheduleRow(record, now).nextRunAt),
    ).toEqual([undefined, undefined, undefined]);
  });

  it('tells a chat routine from a workflow schedule by its projected action', () => {
    const workflow: ScheduledActivity['action'] = {
      type: 'worktree_pipeline',
      target: { kind: 'global' },
      pipelineId: 'pipeline-1',
      inputs: { token: 'SECRET-INPUT' },
    };
    const workflowSchedule = {
      pipelineId: 'pipeline-1',
      owner: true,
      agentOrigin: false,
    };
    const kinds = [
      activity(),
      // An owned chat routine carries workflowSchedule too.
      activity({
        workflowSchedule,
        ownedPipeline: {
          pipelineId: 'pipeline-1',
          chatEditable: true,
          storedAction: workflow,
        },
      }),
      activity({
        action: workflow,
        workflowSchedule,
        ownedPipeline: {
          pipelineId: 'pipeline-1',
          chatEditable: false,
          storedAction: workflow,
        },
      }),
      activity({ action: workflow, workflowSchedule }),
      // A chat action whose pipeline was edited by hand is not deleted here.
      activity({
        ownedPipeline: {
          pipelineId: 'pipeline-1',
          chatEditable: false,
          storedAction: workflow,
        },
      }),
    ].map((record) => botScheduleRow(record, now).kind);
    expect(kinds).toEqual(['chat', 'chat', 'workflow', 'workflow', 'workflow']);
  });

  it('shows what it cannot read as a read-only row', () => {
    const rows = [
      activity({
        schedule: { kind: 'cron', expression: '61 9 * * *', timezone: 'local' },
      }),
      activity({
        schedule: asStored(
          '{"kind":"rrule","rule":"FREQ=DAILY","timezone":"local"}',
        ),
      }),
      activity({
        schedule: asStored(
          '{"kind":"cron","expression":"0 9 * * *","timezone":"UTC"}',
        ),
      }),
      activity({
        schedule: { kind: 'one_time', runAt: 'soon', timezone: 'local' },
      }),
      activity({ executionLocation: 'cloud' }),
      activity({ executionLocation: 'mars' }),
      activity({
        schedule: { kind: 'one_time', runAt: later, timezone: 'local' },
      }),
    ].map((record) => botScheduleRow(record, now));
    expect(
      rows.map(({ schedule, local, switchable }) => ({
        schedule,
        local,
        switchable,
      })),
    ).toEqual([
      { schedule: { kind: 'unknown' }, local: true, switchable: false },
      { schedule: { kind: 'unknown' }, local: true, switchable: false },
      { schedule: { kind: 'unknown' }, local: true, switchable: false },
      { schedule: { kind: 'unknown' }, local: true, switchable: false },
      {
        schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
        local: false,
        switchable: false,
      },
      {
        schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
        local: false,
        switchable: false,
      },
      {
        schedule: { kind: 'once', runAt: later },
        local: true,
        switchable: true,
      },
    ]);
  });

  it("lists the Bot's own schedules by name, never a chat's sends, and nothing private", () => {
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
      ],
      now,
    );
    expect(rows.map((row) => row.id)).toEqual(['a', 'c', 'b']);
    expect(JSON.stringify(rows)).not.toMatch(
      /SECRET|prompt|message|inputs|botId/,
    );
  });

  it('round trips its five presets exactly and keeps every other cron as written', () => {
    const presets: SchedulePreset[] = [{ kind: 'hourly' }];
    for (let hour = 0; hour < 24; hour++)
      for (let minute = 0; minute < 60; minute++) {
        presets.push(
          { kind: 'daily', hour, minute },
          { kind: 'weekdays', hour, minute },
        );
        for (let day = 0; day < 7; day++)
          presets.push({ kind: 'weekly', day, hour, minute });
      }
    for (const preset of presets) {
      const expression = cronForPreset(preset);
      if (expression === null)
        throw new Error(`no cron for ${JSON.stringify(preset)}`);
      expect(presetForCron(expression)).toEqual(preset);
      const description = describeSchedule({ kind: 'cron', expression });
      if (
        description.kind !== 'cron' ||
        description.words === null ||
        description.showCron
      )
        throw new Error(`no words for ${expression}`);
    }
    expect(cronForPreset({ kind: 'weekdays', hour: 9, minute: 0 })).toBe(
      '0 9 * * 1-5',
    );
    expect(
      describeSchedule({ kind: 'cron', expression: '0 9 * * 1-5' }),
    ).toEqual({
      kind: 'cron',
      words: 'Every weekday at 09:00',
      expression: '0 9 * * 1-5',
      showCron: false,
    });
    for (const preset of [
      { kind: 'daily', hour: 24, minute: 0 },
      { kind: 'weekly', day: 7, hour: 9, minute: 0 },
      { kind: 'weekdays', hour: 9, minute: 1.5 },
    ] as const)
      expect(cronForPreset(preset)).toBe(null);
    for (const expression of [
      '5 * * * *',
      '*/7 * * * *',
      '*/15 * * * *',
      '0 9 1 * *',
      '0 9 * * 1,3',
      '0 9 * * 7',
      '00 9 * * *',
      '0  9 * * *',
      ' 0 9 * * *',
      '0 9 * 1 *',
      'nonsense',
    ]) {
      expect(presetForCron(expression)).toEqual({ kind: 'custom', expression });
      expect(cronForPreset(presetForCron(expression))).toBe(expression);
    }
    expect(
      describeSchedule({ kind: 'cron', expression: '*/15 * * * *' }),
    ).toMatchObject({
      words: 'Every 15 minutes',
      showCron: true,
    });
    expect(
      describeSchedule({ kind: 'cron', expression: '*/7 * * * *' }),
    ).toMatchObject({
      words: null,
      showCron: true,
    });
    expect(describeSchedule({ kind: 'once', runAt: later })).toEqual({
      kind: 'once',
      runAt: later,
    });
    expect(describeSchedule({ kind: 'unknown' })).toEqual({ kind: 'unknown' });
  });
});

describe('Workflow designer: Start chat Setup (CAN-7836 phase 04)', () => {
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

// The Ask an agent Setup cases (formerly workflow-designer-ask-an-agent.test.ts).

interface AgentStep {
  readonly name: string;
  readonly pipeline: Pipeline;
  readonly step: Step;
  readonly inputs: WorkflowStepInputs;
}

const agentSteps: AgentStep[] = CORPUS_DIRS.flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
    .flatMap((file) => {
      const pipeline = parsePipelineText(
        renderBrandTokens(readFileSync(join(ROOT, dir, file), 'utf8')),
      );
      return Object.entries(pipeline.jobs).flatMap(([jobId, job]) =>
        job.steps.flatMap((step, index) =>
          workflowSetupLayout(step.uses) === 'ask-an-agent'
            ? [
                {
                  name: `${dir}/${file} ${jobId}[${String(index)}]`,
                  pipeline,
                  step,
                  inputs: step.with ?? {},
                },
              ]
            : [],
        ),
      );
    }),
);

const CLAUDE_MODEL = 'golden-claude-model';
const CODEX_MODEL = 'golden-codex-model';

/** The keys whose values differ between two input maps. */
function changedKeys(
  before: WorkflowStepInputs,
  after: WorkflowStepInputs,
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => before[key] !== after[key]).sort();
}

function agentInputsOf(
  edit: AskAnAgentEdit,
): Record<string, WorkflowStepInputValue> {
  if (!edit.ok) throw new Error(`refused: ${edit.reason}`);
  return edit.inputs;
}

/** What the action's own parser says about a step's inputs. */
function parses(inputs: WorkflowStepInputs): void {
  const literal = (key: string): string | undefined => {
    const value = inputs[key];
    return value === undefined || String(value).includes('${{')
      ? undefined
      : String(value);
  };
  const preset = parsePermissionPreset(literal('permission_preset'));
  validateStructuredOutputInputs(
    preset,
    parseStructuredSchema(literal('structured_output_schema')),
  );
  parseThinkingEffort(literal('thinking_effort'));
  parseMaxTurns(literal('max_turns'));
}

describe('Workflow designer: Ask an agent Setup (CAN-7836 phase 03)', () => {
  // Its own model catalog, set after the action Setup cases above have run,
  // as when this block was its own file.
  beforeAll(() => {
    initClaudeModels([{ id: CLAUDE_MODEL, label: 'Claude (golden)' }]);
    initCodexModels([{ id: CODEX_MODEL, label: 'Codex (golden)' }]);
  });

  it('finds the corpus Ask an agent steps', () => {
    expect(agentSteps.length).toBeGreaterThanOrEqual(10);
  });

  it('reads and writes back every corpus step unchanged', () => {
    for (const { name, pipeline, inputs } of agentSteps) {
      const setup = readAskAnAgentSetup(inputs);
      const edited = askAnAgentEditedInputs(inputs);
      const harness = designerAgentHarness(pipeline, inputs.model);
      // More inputs holds every other input, and writes back in place.
      const merged = mergeMoreInputs(
        inputs,
        edited,
        moreInputsOf(inputs, edited),
      );
      expect([
        name,
        merged !== null && sameWorkflowStepInputs(merged, inputs),
      ]).toEqual([name, true]);
      // Each control writing what it shows is a no-op.
      for (const key of edited)
        expect([
          name,
          key,
          sameWorkflowStepInputs(
            setWorkflowStepInput(inputs, key, inputs[key]),
            inputs,
          ),
        ]).toEqual([name, key, true]);
      if (setup.tools.kind === 'value')
        expect(
          sameWorkflowStepInputs(
            agentInputsOf(
              setAskAnAgentTools(inputs, setup.tools.value, harness),
            ),
            inputs,
          ),
        ).toBe(true);
      if (setup.model.kind !== 'other')
        expect(
          sameWorkflowStepInputs(
            agentInputsOf(
              setAskAnAgentModel(
                inputs,
                setup.model.kind === 'value' ? setup.model.value : undefined,
                harness,
              ),
            ),
            inputs,
          ),
        ).toBe(true);
      const plan = inputs.permission_preset === 'plan';
      if (!plan || setup.response.kind === 'text')
        expect([
          name,
          sameWorkflowStepInputs(
            agentInputsOf(setAskAnAgentResponse(inputs, setup.response)),
            inputs,
          ),
        ]).toEqual([name, true]);
    }
  });

  it('keeps an expression or a value no control names in More inputs', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Summarize the plan.',
      model: '${{ fromJson(inputs.providers).model }}',
      thinking_effort: '${{ inputs.effort }}',
      permission_preset: 'readonly',
      max_turns: '12',
      fast_mode: 'yes',
      notes: 'kept',
    };
    const setup = readAskAnAgentSetup(inputs);
    expect(setup.model.kind).toBe('other');
    expect(setup.thinking.kind).toBe('other');
    expect(setup.tools.kind).toBe('other');
    expect(setup.maxTurns.kind).toBe('other');
    expect(setup.fastMode.kind).toBe('other');
    const edited = askAnAgentEditedInputs(inputs);
    expect(Object.keys(moreInputsOf(inputs, edited)).sort()).toEqual([
      'fast_mode',
      'max_turns',
      'model',
      'notes',
      'permission_preset',
      'thinking_effort',
    ]);
    // An expression model leaves the harness unknown.
    expect(designerAgentHarness({}, inputs.model)).toBe('unknown');
  });

  it('refuses a More inputs rename onto an input the layout edits', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Keep me.',
      notes: 'Also keep me.',
    };
    const edited = askAnAgentEditedInputs(inputs);
    // Renaming `notes` to `prompt` would drop one of the two values.
    expect(mergeMoreInputs(inputs, edited, { prompt: 'Also keep me.' })).toBe(
      null,
    );
    expect(
      mergeMoreInputs(inputs, edited, { renamed: 'Also keep me.' }),
    ).toEqual({ prompt: 'Keep me.', renamed: 'Also keep me.' });
  });

  it('reads presets as the runner does, trimmed, keeping their spelling', () => {
    const plan: WorkflowStepInputs = {
      prompt: 'Plan it.',
      permission_preset: ' plan ',
    };
    expect(readAskAnAgentSetup(plan).tools).toEqual({
      kind: 'value',
      value: 'plan',
    });
    expect(
      setAskAnAgentResponse(plan, {
        kind: 'fields',
        fields: [{ name: 'done', type: 'boolean', required: true }],
      }).ok,
    ).toBe(false);
    expect(agentInputsOf(setAskAnAgentTools(plan, 'plan', 'claude'))).toEqual(
      plan,
    );
    const none: WorkflowStepInputs = {
      prompt: 'Answer.',
      permission_preset: ' none ',
    };
    expect(setAskAnAgentModel(none, CODEX_MODEL, 'codex').ok).toBe(false);
    // A preset set by an expression may be No tools when it runs.
    expect(
      setAskAnAgentModel(
        { prompt: 'Answer.', permission_preset: '${{ inputs.tools }}' },
        CODEX_MODEL,
        'codex',
      ).ok,
    ).toBe(false);
  });

  it('treats tools set by an expression as possibly Plan for fields', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
    };
    expect(
      setAskAnAgentResponse(inputs, {
        kind: 'fields',
        fields: [{ name: 'done', type: 'boolean', required: true }],
      }).ok,
    ).toBe(false);
    // A schema the step already has writes back unchanged.
    const withSchema: WorkflowStepInputs = {
      ...inputs,
      structured_output_schema: '${{ env.SCHEMA }}',
    };
    expect(
      agentInputsOf(
        setAskAnAgentResponse(withSchema, {
          kind: 'schema',
          text: '${{ env.SCHEMA }}',
        }),
      ),
    ).toEqual(withSchema);
  });

  it('keeps inputs More inputs held when the panel opened there', () => {
    const opened: WorkflowStepInputs = {
      prompt: 'Answer.',
      model: '${{ inputs.model }}',
    };
    const edited = askAnAgentEditedInputs(opened);
    const kept = new Set(ASK_AN_AGENT_INPUTS.filter((key) => !edited.has(key)));
    // Typing in More inputs takes the expression away for a moment.
    const typing: WorkflowStepInputs = { prompt: 'Answer.', model: '$' };
    expect(
      keepInMoreInputs(readAskAnAgentSetup(typing), typing, kept).model,
    ).toEqual({ kind: 'other', text: '$' });
    expect(
      mergeMoreInputs(typing, edited, { model: '${{ inputs.m }}' }),
    ).toEqual({ prompt: 'Answer.', model: '${{ inputs.m }}' });
  });

  it('keeps a response field’s key when only its type or required changes', () => {
    const schema =
      '{"type":"object","additionalProperties":false,"properties":{"summary ":{"type":"string"}},"required":["summary "]}';
    const inputs: WorkflowStepInputs = {
      prompt: 'Summarize.',
      structured_output_schema: schema,
    };
    const response = readAskAnAgentSetup(inputs).response;
    expect(response.kind).toBe('fields');
    if (response.kind !== 'fields') return;
    const next = agentInputsOf(
      setAskAnAgentResponse(inputs, {
        kind: 'fields',
        fields: response.fields.map((field) => ({ ...field, required: false })),
      }),
    );
    expect(String(next.structured_output_schema)).toContain('"summary "');
  });

  it('flags No tools only on harnesses that refuse it', () => {
    const none: WorkflowStepInputs = {
      prompt: 'Answer.',
      permission_preset: 'none',
    };
    // Cursor and other non-Codex harnesses run a No tools step.
    expect(setAskAnAgentModel(none, 'cursor:fast', 'other').ok).toBe(true);
    expect(setAskAnAgentModel(none, CODEX_MODEL, 'codex').ok).toBe(false);
  });

  it('checks coupled inputs More inputs changes', () => {
    const harnessOf = (
      model: WorkflowStepInputValue | undefined,
    ): AskAnAgentHarness => designerAgentHarness({}, model);
    const before: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
      structured_output_schema: '{"type":"object"}',
    };
    // Plan typed over an expression, next to a schema, is refused.
    expect(
      askAnAgentInputsProblem(
        before,
        { ...before, permission_preset: 'plan' },
        harnessOf,
      ),
    ).not.toBeNull();
    expect(
      askAnAgentInputsProblem(
        before,
        { ...before, permission_preset: 'read_only' },
        harnessOf,
      ),
    ).toBeNull();
    // An unrelated change leaves what the step already had alone.
    expect(
      askAnAgentInputsProblem(before, { ...before, notes: 'x' }, harnessOf),
    ).toBeNull();
    // No tools on a Codex model is refused.
    const none: WorkflowStepInputs = {
      prompt: 'Answer.',
      permission_preset: 'none',
      model: '${{ inputs.model }}',
    };
    expect(
      askAnAgentInputsProblem(none, { ...none, model: CODEX_MODEL }, harnessOf),
    ).not.toBeNull();
  });

  it('keeps an own __proto__ input when another input changes', () => {
    const inputs: WorkflowStepInputs = Object.fromEntries([
      ['prompt', 'Answer.'],
      ['__proto__', 'kept'],
    ]);
    const next = setWorkflowStepInput(inputs, 'prompt', 'Changed.');
    expect(Object.prototype.hasOwnProperty.call(next, '__proto__')).toBe(true);
    const edited = askAnAgentEditedInputs(inputs);
    const merged = mergeMoreInputs(
      inputs,
      edited,
      moreInputsOf(inputs, edited),
    );
    expect(
      merged !== null &&
        Object.prototype.hasOwnProperty.call(merged, '__proto__'),
    ).toBe(true);
  });

  it('clears tools back to the default and stores a typed model ID', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Answer.',
      permission_preset: 'read_only',
    };
    expect(
      'permission_preset' in agentInputsOf(clearAskAnAgentTools(inputs)),
    ).toBe(false);
    // A built-in alias typed as an ID is stored as written.
    expect(
      agentInputsOf(
        setAskAnAgentModel({ prompt: 'Answer.' }, '$cheap', 'unknown'),
      ).model,
    ).toBe('$cheap');
  });

  it('round-trips fields with number-like names', () => {
    const fields = [
      { name: '2', type: 'string' as const, required: true },
      { name: '1', type: 'number' as const, required: true },
    ];
    const written = writeAskAnAgentFields(fields);
    expect(readAskAnAgentFields(written)).not.toBeNull();
    expect(
      readAskAnAgentSetup({ prompt: 'x', structured_output_schema: written })
        .response.kind,
    ).toBe('fields');
  });

  it('resolves built-in aliases first and never trips on prototype names', () => {
    // `$cheap` expands to `sonnet`, which this workflow declares as its own
    // alias: run preferences can replace it, so No tools isn't offered.
    const pipeline: Pick<Pipeline, 'model_aliases'> = {
      model_aliases: [
        { id: 'sonnet', name: 'Sonnet', defaults: { base: CLAUDE_MODEL } },
      ],
    };
    expect(designerAgentHarness(pipeline, '$cheap')).toBe('unknown');
    for (const id of ['constructor', 'toString', '__proto__'])
      expect(designerAgentHarness({}, id)).toBe('unknown');
  });

  it('keeps a large schema as text and a refused rename out of the draft', () => {
    const many = writeAskAnAgentFields(
      Array.from({ length: 201 }, (_, index) => ({
        name: `f${String(index)}`,
        type: 'string' as const,
        required: true,
      })),
    );
    expect(
      readAskAnAgentSetup({ prompt: 'x', structured_output_schema: many })
        .response.kind,
    ).toBe('schema');
    const two = writeAskAnAgentFields([
      { name: 'a', type: 'string', required: true },
      { name: 'b', type: 'string', required: true },
    ]);
    const inputs: WorkflowStepInputs = {
      prompt: 'x',
      structured_output_schema: two,
    };
    // Renaming `b` to `a` is refused whole; the stored keys don't change.
    expect(
      setAskAnAgentResponse(inputs, {
        kind: 'fields',
        fields: [
          { name: 'a', type: 'string', required: true },
          { name: 'a', type: 'string', required: true },
        ],
      }).ok,
    ).toBe(false);
  });

  it('edits a schema the step has while tools are an expression', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
      structured_output_schema: '{"type":"object"}',
    };
    expect(
      agentInputsOf(
        setAskAnAgentResponse(inputs, {
          kind: 'schema',
          text: '{"type":"object","properties":{}}',
        }),
      ).structured_output_schema,
    ).toBe('{"type":"object","properties":{}}');
  });

  it('hands an input a control wrote as an expression to More inputs', () => {
    const opened: WorkflowStepInputs = { prompt: 'Answer.', model: 'sonnet' };
    const edited = askAnAgentEditedInputs(opened);
    expect(edited.has('model')).toBe(true);
    const next = narrowEditedInputs(edited, {
      ...opened,
      model: '${{ inputs.model }}',
    });
    expect(next.has('model')).toBe(false);
    expect(Object.keys(moreInputsOf({ ...opened, model: 'x' }, next))).toEqual([
      'model',
    ]);
    // Nothing moves when every value is still one a control shows.
    expect(narrowEditedInputs(edited, opened)).toBe(edited);
  });

  it('caps response fields and keeps an overridden prompt with its control', () => {
    const fields = Array.from({ length: 201 }, (_, index) => ({
      name: `f${String(index)}`,
      type: 'string' as const,
      required: false,
    }));
    expect(
      setAskAnAgentResponse({ prompt: 'x' }, { kind: 'fields', fields }).ok,
    ).toBe(false);
    expect(
      setAskAnAgentResponse(
        { prompt: 'x' },
        { kind: 'fields', fields: fields.slice(0, 200) },
      ).ok,
    ).toBe(true);
    // A numeric inline prompt the agent won't read stays read-only above.
    const inputs: WorkflowStepInputs = { prompt: 42, prompt_file: 'p.md' };
    const edited = askAnAgentEditedInputs(inputs);
    expect(Object.keys(moreInputsOf(inputs, edited))).toEqual([]);
  });

  it('starts a raw schema, guards fast mode and malformed aliases', () => {
    const nested = '{"type":"object","properties":{"items":{"type":"array"}}}';
    expect(
      agentInputsOf(
        setAskAnAgentResponse(
          { prompt: 'x' },
          { kind: 'schema', text: nested },
        ),
      ).structured_output_schema,
    ).toBe(nested);
    expect(askAnAgentFastModeSettable('claude')).toBe(false);
    expect(askAnAgentFastModeSettable('codex')).toBe(true);
    for (const model_aliases of [{ reviewer: 'x' }, 'reviewer', [null, 3]])
      expect(
        designerAgentHarness(
          Object.fromEntries([['model_aliases', model_aliases]]),
          'reviewer',
        ),
      ).toBe('unknown');
  });

  it('keeps a stored schema when its box is cleared, and guards alias defaults', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
      structured_output_schema: '{"type":"object"}',
    };
    expect(
      setAskAnAgentResponse(inputs, { kind: 'schema', text: '  ' }).ok,
    ).toBe(false);
    for (const defaults of [null, 'sonnet', ['a']])
      expect(
        designerAgentHarness(
          Object.fromEntries([
            ['model_aliases', [{ id: 'reviewer', name: 'R', defaults }]],
          ]),
          'reviewer',
        ),
      ).toBe('unknown');
  });

  it('offers per-step fast mode only where the runner reads it', () => {
    expect(askAnAgentFastModeSettable('codex')).toBe(true);
    expect(askAnAgentFastModeSettable('other')).toBe(false);
  });

  it('ignores aliases whose defaults hold non-text fields', () => {
    for (const plugin_collection_id of [3, { id: 'x' }, ['x']])
      expect(
        designerAgentHarness(
          Object.fromEntries([
            [
              'model_aliases',
              [
                {
                  id: 'reviewer',
                  name: 'R',
                  defaults: { base: CLAUDE_MODEL, plugin_collection_id },
                },
              ],
            ],
          ]),
          'reviewer',
        ),
      ).toBe('unknown');
  });

  it('refuses a schema the runner can’t parse, keeping the stored one', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'x',
      structured_output_schema: '{"type":"object"}',
    };
    for (const text of [
      '{"type":',
      '[1, 2]',
      '"text"',
      '${{ env.REVIEW_SCHEMA',
      '${{ env.\nREVIEW_SCHEMA }}',
    ])
      expect(setAskAnAgentResponse(inputs, { kind: 'schema', text }).ok).toBe(
        false,
      );
    for (const text of [
      '${{ env.SCHEMA }}',
      '{"type":"object","properties":${{ env.RESPONSE_PROPERTIES }}}',
    ])
      expect(setAskAnAgentResponse(inputs, { kind: 'schema', text }).ok).toBe(
        true,
      );
  });

  it('accepts a schema template whose expressions supply object members', () => {
    const inputs: WorkflowStepInputs = { prompt: 'Review it.' };
    for (const text of [
      '{"type":"object","properties":{${{ env.RESPONSE_PROPERTIES }}}}',
      '{"type":${{ env.T }},"properties":{"a":{"type":"string"},${{ env.MORE }}}}',
      '{"type":"object"${{ env.EXTRA_SCHEMA_MEMBERS }}}',
      '{${{ env.LEADING_MEMBERS }} "type":"object"}',
    ])
      expect(setAskAnAgentResponse(inputs, { kind: 'schema', text }).ok).toBe(
        true,
      );
    // An expression may close what's open: the run checks it.
    expect(
      askAnAgentSchemaCheckedAtRun(
        '{"type":"object","properties":{${{ env.P }}',
      ),
    ).toBe(true);
    // An unfinished one is refused.
    expect(
      setAskAnAgentResponse(inputs, {
        kind: 'schema',
        text: '{"type":"object","properties":{${{ env.P',
      }).ok,
    ).toBe(false);
  });

  it('keeps every response field required on a Codex model', () => {
    const fields = [
      { name: 'a', type: 'string' as const, required: true },
      { name: 'b', type: 'string' as const, required: false },
    ];
    const inputs: WorkflowStepInputs = { prompt: 'Check it.' };
    expect(askAnAgentOptionalFieldsSettable('codex')).toBe(false);
    expect(askAnAgentOptionalFieldsSettable('claude')).toBe(true);
    expect(
      setAskAnAgentResponse(inputs, { kind: 'fields', fields }, 'codex').ok,
    ).toBe(false);
    const claude = agentInputsOf(
      setAskAnAgentResponse(inputs, { kind: 'fields', fields }, 'claude'),
    );
    // A step with an optional field can't move to Codex.
    expect(setAskAnAgentModel(claude, 'gpt', 'codex', 'claude').ok).toBe(false);
    // One already optional on Codex stays editable.
    expect(
      setAskAnAgentResponse(
        claude,
        {
          kind: 'fields',
          fields: [...fields, { name: 'c', type: 'string', required: true }],
        },
        'codex',
      ).ok,
    ).toBe(true);
    expect(
      askAnAgentInputsProblem(claude, { ...claude, model: 'gpt' }, (model) =>
        model === 'gpt' ? 'codex' : 'claude',
      ),
    ).toBe(ASK_AN_AGENT_REFUSALS.optionalFieldsCodex);
  });

  it('reads optional properties from the schema however it is written', () => {
    const optional: WorkflowStepInputs = {
      prompt: 'Check it.',
      structured_output_schema: JSON.stringify(
        {
          type: 'object',
          properties: { a: { type: 'string' }, b: { type: 'string' } },
          required: ['a'],
        },
        null,
        2,
      ),
    };
    expect(setAskAnAgentModel(optional, 'gpt', 'codex', 'claude').ok).toBe(
      false,
    );
    const nested: WorkflowStepInputs = {
      prompt: 'Check it.',
      structured_output_schema:
        '{ "type": "object", "properties": { "a": { "type": "object", "properties": { "x": { "type": "string" } } } }, "required": ["a"] }',
    };
    expect(setAskAnAgentModel(nested, 'gpt', 'codex', 'claude').ok).toBe(false);
    // Schema text typed on a Codex step can't add one either.
    expect(
      setAskAnAgentResponse(
        { prompt: 'Check it.' },
        {
          kind: 'schema',
          text: String(optional.structured_output_schema),
        },
        'codex',
      ).ok,
    ).toBe(false);
    // An expression schema is resolved only when the step runs.
    expect(
      setAskAnAgentModel(
        { prompt: 'Check it.', structured_output_schema: '${{ env.SCHEMA }}' },
        'gpt',
        'codex',
        'claude',
      ).ok,
    ).toBe(true);
  });

  it('leaves a schema with many expressions to the run, and stays fast', () => {
    const inputs: WorkflowStepInputs = { prompt: 'Check it.' };
    const members = Array.from(
      { length: 6 },
      (_, index) => `\${{ env.M${String(index)} }}`,
    ).join(',');
    const text = `{"type":"object","properties":{${members}}}`;
    expect(askAnAgentSchemaCheckedAtRun(text)).toBe(true);
    expect(setAskAnAgentResponse(inputs, { kind: 'schema', text }).ok).toBe(
      true,
    );
    // An unfinished one is still refused.
    expect(
      setAskAnAgentResponse(inputs, {
        kind: 'schema',
        text: `${text.slice(0, -2)} \${{ env.X`,
      }).ok,
    ).toBe(false);
    // Long unfinished text is refused at once.
    const slow = `{"a":${'${{ '.repeat(2000)}${' '.repeat(20000)}}`;
    const started = Date.now();
    expect(
      setAskAnAgentResponse(inputs, { kind: 'schema', text: slow }).ok,
    ).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('flags another input that reaches the runner as Tools', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: 'read_only',
      'permission-preset': 'dangerous_all',
    };
    expect(askAnAgentInputCollisions(inputs, 'permission_preset')).toEqual([
      'permission-preset',
    ]);
    expect(setAskAnAgentTools(inputs, 'plan', 'claude').ok).toBe(false);
    // More inputs can't add one.
    const clean: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: 'read_only',
    };
    expect(
      askAnAgentInputsProblem(
        clean,
        { ...clean, 'Permission Preset': 'dangerous_all' },
        () => 'claude',
      ),
    ).toBe(ASK_AN_AGENT_REFUSALS.inputCollision);
  });

  it('refuses moving an expression preset that may be none to Codex', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      model: '$fast',
      permission_preset: "${{ 'none' }}",
    };
    expect(setAskAnAgentModel(inputs, 'gpt', 'codex', 'unknown').ok).toBe(
      false,
    );
    const harnessOf = (
      model: WorkflowStepInputValue | undefined,
    ): AskAnAgentHarness => (model === 'gpt' ? 'codex' : 'unknown');
    expect(
      askAnAgentInputsProblem(inputs, { ...inputs, model: 'gpt' }, harnessOf),
    ).toBe(ASK_AN_AGENT_REFUSALS.noToolsModel);
    // One that resolves to a preset Codex runs is fine.
    const readOnly = { ...inputs, permission_preset: "${{ 'read_only' }}" };
    expect(setAskAnAgentModel(readOnly, 'gpt', 'codex', 'unknown').ok).toBe(
      true,
    );
  });

  it('resolves a quoted Plan preset next to a schema', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
      structured_output_schema: '{"type":"object"}',
    };
    const harnessOf = (): AskAnAgentHarness => 'claude';
    expect(
      askAnAgentInputsProblem(
        inputs,
        { ...inputs, permission_preset: "${{ 'plan' }}" },
        harnessOf,
      ),
    ).toBe(ASK_AN_AGENT_REFUSALS.fieldsWithPlan);
    // A quoted preset that works with a schema is fine.
    expect(
      askAnAgentInputsProblem(
        inputs,
        { ...inputs, permission_preset: "${{ 'read_only' }}" },
        harnessOf,
      ),
    ).toBeNull();
    // Spaces inside the quotes are trimmed, as the runner reads it.
    expect(
      askAnAgentInputsProblem(
        inputs,
        { ...inputs, permission_preset: "${{ ' plan ' }}" },
        harnessOf,
      ),
    ).toBe(ASK_AN_AGENT_REFUSALS.fieldsWithPlan);
    expect(
      setAskAnAgentModel(
        { prompt: 'Check it.', permission_preset: "${{ ' none ' }}" },
        'gpt',
        'codex',
        'claude',
      ).ok,
    ).toBe(false);
    // A schema can't be added under one.
    expect(
      setAskAnAgentResponse(
        { prompt: 'Check it.', permission_preset: "${{ 'plan' }}" },
        { kind: 'schema', text: '{"type":"object"}' },
      ).ok,
    ).toBe(false);
    expect(
      setAskAnAgentResponse(
        { prompt: 'Check it.', permission_preset: "${{ 'read_only' }}" },
        { kind: 'schema', text: '{"type":"object"}' },
      ).ok,
    ).toBe(true);
  });

  it('locks the prompt when another input reaches the runner as its file', () => {
    const inputs: WorkflowStepInputs = {
      prompt: 'old',
      'prompt-file': 'prompt.md',
    };
    expect(askAnAgentPromptCollides(inputs)).toBe(true);
    expect(writeAskAnAgentPromptHere(inputs, 'new').ok).toBe(false);
    expect(askAnAgentPromptCollides({ prompt: 'old' })).toBe(false);
  });

  it('accepts a template whose expression adds array entries', () => {
    const text =
      '{"type":"object","properties":{"a":{"type":"string"}},"required":["a"${{ env.MORE_REQUIRED }}]}';
    expect(
      setAskAnAgentResponse({ prompt: 'Check it.' }, { kind: 'schema', text })
        .ok,
    ).toBe(true);
  });

  it('leaves schema fragments to the run, and refuses Plan under another name', () => {
    const inputs: WorkflowStepInputs = { prompt: 'Check it.' };
    for (const text of [
      '${{ env.A }} ${{ env.B }}',
      '${{ env.OBJECT_START }} "more": {"type":"string"} ${{ env.OBJECT_END }}',
    ]) {
      expect(setAskAnAgentResponse(inputs, { kind: 'schema', text }).ok).toBe(
        true,
      );
      expect(askAnAgentSchemaCheckedAtRun(text)).toBe(true);
    }
    // Literal text is still checked here.
    expect(askAnAgentSchemaCheckedAtRun('{"type":"object"}')).toBe(false);
    expect(
      setAskAnAgentResponse(inputs, { kind: 'schema', text: '{"type":' }).ok,
    ).toBe(false);
    // Many unfinished expressions across lines are scanned at once.
    const many = '${{ a\n'.repeat(20000);
    const started = Date.now();
    expect(
      setAskAnAgentResponse(inputs, { kind: 'schema', text: many }).ok,
    ).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    const dashed: WorkflowStepInputs = {
      prompt: 'Check it.',
      'permission-preset': 'plan',
    };
    expect(
      setAskAnAgentResponse(dashed, {
        kind: 'schema',
        text: '{"type":"object"}',
      }).ok,
    ).toBe(false);
    expect(
      setAskAnAgentResponse(dashed, {
        kind: 'fields',
        fields: [{ name: 'a', type: 'string', required: true }],
      }).ok,
    ).toBe(false);
  });

  it('reads the schema and preset under every spelling the runner reads', () => {
    const upper: WorkflowStepInputs = {
      prompt: 'Check it.',
      STRUCTURED_OUTPUT_SCHEMA: '{"type":"object"}',
    };
    expect(setAskAnAgentTools(upper, 'plan', 'claude').ok).toBe(false);
    expect(
      askAnAgentInputsProblem(
        upper,
        { ...upper, permission_preset: 'plan' },
        () => 'claude',
      ),
    ).toBe(ASK_AN_AGENT_REFUSALS.fieldsWithPlan);
    // A preset under another spelling counts for No tools too.
    expect(
      setAskAnAgentModel(
        { prompt: 'Check it.', 'permission-preset': 'none' },
        'gpt',
        'codex',
        'claude',
      ).ok,
    ).toBe(false);
  });

  it('keeps a prompt file made only of expressions as a fallback', () => {
    expect(
      readAskAnAgentSetup({
        prompt_file: '${{ inputs.directory }} ${{ inputs.file }}',
        prompt: 'Fallback.',
      }).promptFileExpression,
    ).toBe(true);
    expect(
      readAskAnAgentSetup({
        prompt_file: 'prompts/${{ inputs.kind }}.md',
        prompt: 'Never read.',
      }).promptFileExpression,
    ).toBe(false);
  });

  it('names every input the runner may read instead of what Setup sets', () => {
    const dashed: WorkflowStepInputs = {
      prompt: 'Check it.',
      'structured-output-schema': '{"type":"object"}',
    };
    expect(askAnAgentCollidingInputs(dashed)).toEqual([
      'structured-output-schema',
    ]);
    expect(setAskAnAgentResponse(dashed, { kind: 'text' }).ok).toBe(false);
    // An INPUT_ value inherited from the environment counts too.
    expect(
      askAnAgentCollidingInputs({ prompt: 'Inline.' }, [
        'INPUT_PROMPT_FILE',
        'HOME',
      ]),
    ).toEqual(['INPUT_PROMPT_FILE']);
    expect(askAnAgentCollidingInputs({ prompt: 'Inline.' })).toEqual([]);
    // A trigger input reaches the runner as an INPUT_ variable too.
    expect(
      askAnAgentCollidingInputs({ prompt: 'Inline.' }, [
        askAnAgentRunnerVariable('prompt_file'),
      ]),
    ).toEqual(['INPUT_PROMPT_FILE']);
    // A step that sets the input itself overrides what it inherits.
    expect(
      askAnAgentCollidingInputs({ prompt: 'Inline.', model: 'm' }, [
        askAnAgentRunnerVariable('model'),
      ]),
    ).toEqual([]);
  });

  it('knows a prompt file that always resolves blank', () => {
    for (const text of [
      "${{ '' }}",
      '${{ null }}',
      '${{ (null) }}',
      "${{ ((' ')) }}",
      '${{ " " }} ${{ \'\' }}',
    ])
      expect(askAnAgentPromptFileResolvesBlank(text)).toBe(true);
    for (const text of [
      'prompt.md',
      '${{ inputs.prompt_file }}',
      "prompts/${{ '' }}.md",
    ])
      expect(askAnAgentPromptFileResolvesBlank(text)).toBe(false);
  });

  it('locks only on inherited inputs the runner can read', () => {
    // The action defaults these, so the step runner always sets them.
    expect(
      askAnAgentCollidingInputs({ prompt_file: 'p.md' }, [
        askAnAgentRunnerVariable('prompt'),
      ]),
    ).toEqual([]);
    expect(
      askAnAgentCollidingInputs({ prompt: 'x' }, [
        'INPUT_PERMISSION_PRESET',
        'INPUT_PERSIST_SESSION',
      ]),
    ).toEqual([]);
    // Writing the prompt here sets the file blank, which overrides an
    // inherited one; removing the file would expose it.
    const inputs: WorkflowStepInputs = {
      prompt: 'Inline.',
      prompt_file: '${{ inputs.prompt_file }}',
    };
    const here = agentInputsOf(writeAskAnAgentPromptHere(inputs));
    expect(
      askAnAgentExposesInherited(inputs, here, ['INPUT_PROMPT_FILE']),
    ).toBe(false);
    expect(
      askAnAgentExposesInherited(
        inputs,
        setWorkflowStepInput(inputs, 'prompt_file', undefined),
        ['INPUT_PROMPT_FILE'],
      ),
    ).toBe(true);
    // Codex takes its inputs from the step, not the environment.
    expect(
      askAnAgentCollidingInputs(
        { prompt: 'Inline.', model: 'gpt' },
        ['INPUT_PROMPT_FILE'],
        'codex',
      ),
    ).toEqual([]);
  });

  it('sets a Plan step’s schema blank, so none can be inherited', () => {
    expect(
      agentInputsOf(
        setAskAnAgentTools({ prompt: 'Plan it.' }, 'plan', 'claude'),
      ),
    ).toEqual({
      prompt: 'Plan it.',
      permission_preset: 'plan',
      structured_output_schema: '',
    });
  });

  it('sets the schema blank for Text, so none can be inherited', () => {
    expect(
      agentInputsOf(
        setAskAnAgentResponse(
          {
            prompt: 'Check it.',
            structured_output_schema: '{"type":"object"}',
          },
          { kind: 'text' },
        ),
      ),
    ).toEqual({ prompt: 'Check it.', structured_output_schema: '' });
  });

  it('takes a Tools preset only whole', () => {
    for (const text of ['none', 'plan', ' read_only ', '${{ inputs.tools }}'])
      expect(isAskAnAgentPresetValue(text)).toBe(true);
    for (const text of ['', 'p', 'pla', '${{ inputs.'])
      expect(isAskAnAgentPresetValue(text)).toBe(false);
  });

  it('offers a turn limit only where the runner reads it', () => {
    expect(askAnAgentMaxTurnsSettable('claude')).toBe(true);
    expect(askAnAgentMaxTurnsSettable('codex')).toBe(false);
    expect(askAnAgentMaxTurnsSettable('other')).toBe(false);
  });

  it('keeps a step editable in More inputs when it already had a conflict', () => {
    const harnessOf = (
      model: WorkflowStepInputValue | undefined,
    ): AskAnAgentHarness => designerAgentHarness({}, model);
    // The gsd-quick shape: an expression model and an expression preset.
    const gsd: WorkflowStepInputs = {
      prompt: 'Plan it.',
      model: '${{ inputs.model }}',
      permission_preset: '${{ inputs.permission_preset }}',
    };
    for (const after of [
      { ...gsd, model: '${{ inputs.other_model }}' },
      { ...gsd, permission_preset: '${{ inputs.tools }}' },
      { ...gsd, model: '$' },
    ])
      expect(askAnAgentInputsProblem(gsd, after, harnessOf)).toBeNull();
    // An expression preset already beside a schema can change.
    const withSchema: WorkflowStepInputs = {
      prompt: 'Check it.',
      permission_preset: '${{ inputs.tools }}',
      structured_output_schema: '{"type":"object"}',
    };
    expect(
      askAnAgentInputsProblem(
        withSchema,
        { ...withSchema, permission_preset: '${{ inputs.other }}' },
        harnessOf,
      ),
    ).toBeNull();
    // A model change keeps the state too.
    expect(
      setAskAnAgentModel(gsd, 'not-a-known-model', 'unknown', 'unknown').ok,
    ).toBe(true);
  });

  it('keeps the inline fallback editable when the prompt file is an expression', () => {
    const inputs: WorkflowStepInputs = {
      prompt_file: '${{ inputs.prompt_file }}',
      prompt: 'Fallback.',
    };
    const setup = readAskAnAgentSetup(inputs);
    expect(setup.promptSource).toBe('file');
    expect(setup.promptFileExpression).toBe(true);
    // A path with fixed text around an expression always names a file.
    const templated: WorkflowStepInputs = {
      prompt_file: 'prompts/${{ inputs.kind }}.md',
      prompt: 'Never read.',
    };
    expect(readAskAnAgentSetup(templated).promptFileExpression).toBe(false);
    expect(askAnAgentEditedInputs(inputs).has('prompt')).toBe(true);
    expect(setWorkflowStepInput(inputs, 'prompt', 'New fallback.')).toEqual({
      prompt_file: '${{ inputs.prompt_file }}',
      prompt: 'New fallback.',
    });
  });

  it('reads a blank schema as none, so Plan stays available', () => {
    for (const blank of ['', '   ']) {
      const inputs: WorkflowStepInputs = {
        prompt: 'Plan it.',
        structured_output_schema: blank,
      };
      expect(readAskAnAgentSetup(inputs).response.kind).toBe('text');
      expect(
        agentInputsOf(setAskAnAgentTools(inputs, 'plan', 'claude')),
      ).toEqual({
        ...inputs,
        permission_preset: 'plan',
      });
      expect(
        agentInputsOf(setAskAnAgentResponse(inputs, { kind: 'text' })),
      ).toEqual(inputs);
    }
  });

  it('treats a workflow model alias as unresolved for No tools', () => {
    const pipeline: Pick<Pipeline, 'model_aliases'> = {
      model_aliases: [
        { id: 'reviewer', name: 'Reviewer', defaults: { base: CLAUDE_MODEL } },
      ],
    };
    expect(designerAgentHarness(pipeline, 'reviewer')).toBe('unknown');
  });

  it('writes only the key each field owns', () => {
    for (const { name, inputs } of agentSteps) {
      const edited = askAnAgentEditedInputs(inputs);
      for (const key of ASK_AN_AGENT_INPUTS) {
        if (!edited.has(key) || key === 'prompt' || key === 'prompt_file')
          continue;
        const next = setWorkflowStepInput(inputs, key, 'changed');
        expect([name, changedKeys(inputs, next)]).toEqual([name, [key]]);
      }
      const response = setAskAnAgentResponse(inputs, {
        kind: 'fields',
        fields: [{ name: 'done', type: 'boolean', required: true }],
      });
      if (response.ok)
        expect([name, changedKeys(inputs, response.inputs)]).toEqual([
          name,
          ['structured_output_schema'],
        ]);
    }
  });

  it('reads a prompt file as the source and switches it in one edit', () => {
    const fileSteps = agentSteps.filter(
      ({ inputs }) => readAskAnAgentSetup(inputs).promptSource === 'file',
    );
    expect(fileSteps.length).toBeGreaterThan(0);
    for (const { name, inputs } of fileSteps) {
      // A file-only step keeps its file until a prompt is written here.
      if (String(inputs.prompt ?? '').trim() === '')
        expect([name, writeAskAnAgentPromptHere(inputs).ok]).toEqual([
          name,
          false,
        ]);
      const here = agentInputsOf(
        writeAskAnAgentPromptHere(inputs, 'Summarize the plan.'),
      );
      // The file is set blank, which reads the prompt here and overrides
      // any inherited one.
      expect([name, 'prompt' in here, here.prompt_file]).toEqual([
        name,
        true,
        '',
      ]);
      expect(readAskAnAgentSetup(here).promptSource).toBe('inline');
      const back = readAskAnAgentPromptFromFile(here, 'prompt.md');
      expect([name, 'prompt' in back, back.prompt_file]).toEqual([
        name,
        false,
        'prompt.md',
      ]);
      expect(readAskAnAgentSetup(back).promptSource).toBe('file');
    }
    // A blank file is read as no file, as the action reads it.
    expect(
      readAskAnAgentSetup({ prompt: 'Hi', prompt_file: '  ' }).promptSource,
    ).toBe('inline');
  });

  it('shows a schema as fields only when they write it back byte for byte', () => {
    const corpusFields = agentSteps.flatMap(({ inputs }) => {
      const response = readAskAnAgentSetup(inputs).response;
      return response.kind === 'fields' ? [{ inputs, response }] : [];
    });
    expect(corpusFields.length).toBeGreaterThan(0);
    for (const { inputs, response } of corpusFields) {
      expect(writeAskAnAgentFields(response.fields)).toBe(
        inputs.structured_output_schema,
      );
      expect(
        parseStructuredSchema(String(inputs.structured_output_schema)),
      ).toBeDefined();
    }
    const written = writeAskAnAgentFields([
      { name: 'plan', type: 'string', required: true },
      { name: 'score', type: 'integer', required: false },
    ]);
    expect(readAskAnAgentFields(written)).toEqual([
      { name: 'plan', type: 'string', required: true },
      { name: 'score', type: 'integer', required: false },
    ]);
    expect(parseStructuredSchema(written)).toEqual({
      type: 'object',
      additionalProperties: false,
      properties: { plan: { type: 'string' }, score: { type: 'integer' } },
      required: ['plan'],
    });
    // Anything else stays as written.
    for (const schema of [
      JSON.stringify(JSON.parse(written), null, 2),
      '{"type":"object","properties":{"plan":{"type":"string","description":"The plan"}}}',
      '{"type":"object","properties":{"items":{"type":"array"}}}',
      '${{ env.REVIEW_SCHEMA }}',
    ])
      expect(
        readAskAnAgentSetup({ prompt: 'x', structured_output_schema: schema })
          .response.kind,
      ).toBe('schema');
    // No rows keeps a schema with no fields (Text removes a schema) and
    // writes nothing on a step with none; a blank or repeated name is
    // refused.
    const empty = writeAskAnAgentFields([]);
    expect(
      agentInputsOf(
        setAskAnAgentResponse(
          { prompt: 'x', structured_output_schema: written },
          { kind: 'fields', fields: [] },
        ),
      ).structured_output_schema,
    ).toBe(empty);
    expect(
      agentInputsOf(
        setAskAnAgentResponse(
          { prompt: 'x', structured_output_schema: empty },
          { kind: 'fields', fields: [] },
        ),
      ),
    ).toEqual({ prompt: 'x', structured_output_schema: empty });
    expect(
      agentInputsOf(
        setAskAnAgentResponse({ prompt: 'x' }, { kind: 'fields', fields: [] }),
      ),
    ).toEqual({ prompt: 'x' });
    for (const fields of [
      [{ name: ' ', type: 'string' as const, required: true }],
      [
        { name: 'a', type: 'string' as const, required: true },
        { name: 'a', type: 'number' as const, required: false },
      ],
    ])
      expect(
        setAskAnAgentResponse({ prompt: 'x' }, { kind: 'fields', fields }).ok,
      ).toBe(false);
  });

  it('never combines Plan with a response schema', () => {
    const fields = {
      kind: 'fields' as const,
      fields: [{ name: 'done', type: 'boolean' as const, required: true }],
    };
    const plan: WorkflowStepInputs = {
      prompt: 'Plan it.',
      permission_preset: 'plan',
    };
    expect(setAskAnAgentResponse(plan, fields).ok).toBe(false);
    expect(
      setAskAnAgentResponse(plan, { kind: 'schema', text: '{"type":"object"}' })
        .ok,
    ).toBe(false);
    const withSchema = agentInputsOf(
      setAskAnAgentResponse({ prompt: 'Check it.' }, fields),
    );
    expect(setAskAnAgentTools(withSchema, 'plan', 'claude').ok).toBe(false);
    // Text clears the schema, after which Plan applies.
    const text = agentInputsOf(
      setAskAnAgentResponse(withSchema, { kind: 'text' }),
    );
    const planned = agentInputsOf(setAskAnAgentTools(text, 'plan', 'claude'));
    expect(() => parses(planned)).not.toThrow();
  });

  it('offers No tools only on a model it knows runs on Claude', () => {
    const pipeline: Pick<Pipeline, 'model_aliases'> = {};
    expect(designerAgentHarness(pipeline, undefined)).toBe('claude');
    expect(designerAgentHarness(pipeline, CLAUDE_MODEL)).toBe('claude');
    expect(designerAgentHarness(pipeline, CODEX_MODEL)).toBe('codex');
    expect(designerAgentHarness(pipeline, 'not-a-known-model')).toBe('unknown');
    expect(designerAgentHarness(pipeline, '${{ inputs.model }}')).toBe(
      'unknown',
    );
    const inputs: WorkflowStepInputs = { prompt: 'Answer.' };
    expect(setAskAnAgentTools(inputs, 'none', 'claude').ok).toBe(true);
    expect(setAskAnAgentTools(inputs, 'none', 'codex').ok).toBe(false);
    expect(setAskAnAgentTools(inputs, 'none', 'unknown').ok).toBe(false);
    // A step set to No tools keeps a model that runs it.
    const none: WorkflowStepInputs = {
      prompt: 'Answer.',
      permission_preset: 'none',
    };
    expect(
      setAskAnAgentModel(
        none,
        CODEX_MODEL,
        designerAgentHarness(pipeline, CODEX_MODEL),
      ).ok,
    ).toBe(false);
    expect(
      setAskAnAgentModel(
        none,
        'not-a-known-model',
        designerAgentHarness(pipeline, 'not-a-known-model'),
      ).ok,
    ).toBe(false);
    expect(
      setAskAnAgentModel(
        none,
        CLAUDE_MODEL,
        designerAgentHarness(pipeline, CLAUDE_MODEL),
      ).ok,
    ).toBe(true);
  });

  it('writes nothing for a blank choice and removes nothing it did not set', () => {
    for (const { name, pipeline, inputs } of agentSteps) {
      const harness = designerAgentHarness(pipeline, inputs.model);
      if (inputs.model === undefined)
        expect([
          name,
          sameWorkflowStepInputs(
            agentInputsOf(setAskAnAgentModel(inputs, undefined, harness)),
            inputs,
          ),
        ]).toEqual([name, true]);
      for (const key of ASK_AN_AGENT_INPUTS)
        if (inputs[key] === undefined)
          expect(
            sameWorkflowStepInputs(
              setWorkflowStepInput(inputs, key, undefined),
              inputs,
            ),
          ).toBe(true);
    }
  });

  it('leaves every corpus step one the action parses after each edit', () => {
    for (const { name, pipeline, inputs } of agentSteps) {
      const harness = designerAgentHarness(pipeline, inputs.model);
      const edits: AskAnAgentEdit[] = [
        setAskAnAgentTools(inputs, 'read_only', harness),
        setAskAnAgentTools(inputs, 'plan', harness),
        setAskAnAgentResponse(inputs, { kind: 'text' }),
        setAskAnAgentResponse(inputs, {
          kind: 'fields',
          fields: [{ name: 'ok', type: 'boolean', required: true }],
        }),
        setAskAnAgentModel(inputs, CODEX_MODEL, 'codex'),
      ];
      for (const edit of edits)
        if (edit.ok)
          expect(() => {
            try {
              parses(edit.inputs);
            } catch (error) {
              throw new Error(`${name}: ${String(error)}`);
            }
          }).not.toThrow();
    }
  });
});
