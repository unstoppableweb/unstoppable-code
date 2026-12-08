import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { Pipeline, Step } from '@canopy/execution-engine/types/pipeline';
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
} from '@canopy/ui-app/workflows';
import {
  buildStepTargetFromForm,
  readStepTargetForm,
  withStepTarget,
} from '@/lib/pipelineStepTarget';
import { initCodexModels } from '@canopy/execution-engine/model-catalog';
import {
  readCronPreset,
  writeCronPreset,
  type CronPreset,
} from '@canopy/ui-shared/lib/cron-presets';
import { routerModelProblem } from '@/lib/designerAgentHarness';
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
