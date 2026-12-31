import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Pipeline } from '@canopy/pipeline-interop/document';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import { buildExpressionContext } from '@canopy/execution-engine/node/pipelines/executor/execution-context';
import {
  evaluateCondition,
  evaluateExpression,
} from '@canopy/execution-engine/node/pipelines/executor/expression-evaluator';
import {
  contextUse,
  parsesAsCondition,
  readEntryCondition,
  readStepCondition,
  readWorkflowCondition,
  readWorkflowRule,
  templateContextUse,
  templateExpressions,
  writeEntryCondition,
  writeWorkflowCondition,
  writeWorkflowRule,
  type WorkflowRule,
} from '@canopy/pipeline-interop/workflow-designer-conditions';
import {
  setWorkflowStepCondition,
  type WorkflowDesignerEditResult,
} from '@canopy/pipeline-interop/workflow-designer-edits';
import {
  projectWorkflowTrigger,
  setManualEntries,
  type WorkflowManualEntry,
} from '@canopy/pipeline-interop/workflow-designer-trigger';

const ROOT = resolve(__dirname, '../../../../../..');
const CORPUS_DIRS = [
  'packages/desktop-shared/resources/pipelines',
  'example-pipelines',
];
const ROOTS = ['canopy'];
const OPTIONS = { expressionRoots: ROOTS };

function renderBrandTokens(text: string): string {
  return text
    .replaceAll('{{BRAND_EXPRESSION_ROOT}}', 'canopy')
    .replaceAll('{{BRAND_REPORT_ACTION_ID}}', 'pipeline-report')
    .replaceAll('{{BRAND_OUTPUT_VARIABLE_NAME}}', 'brandOutput')
    .replace(/\{\{BRAND_[A-Z_]+\}\}/g, 'BRAND');
}

const corpus = CORPUS_DIRS.flatMap((dir) =>
  readdirSync(join(ROOT, dir))
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => ({
      file: `${dir}/${name}`,
      pipeline: parsePipelineText(
        renderBrandTokens(readFileSync(join(ROOT, dir, name), 'utf8')),
      ),
    })),
);

const TYPE_OF: Readonly<Record<WorkflowManualEntry, string>> = {
  run: 'dispatch',
  'approved-plan': 'plan_ready',
  'new-task': 'task_ready',
};
const RUN = "canopy.event_name == 'dispatch'";
const PLAN = "canopy.event_name == 'plan_ready'";
const TASK = "canopy.event_name == 'task_ready'";
const either = (...conditions: string[]): string =>
  `(${conditions.join(' || ')})`;
const TASK_PATH = 'echo ${{ canopy.event.task_ready.task_path }}';
const PLAN_PATH = 'echo ${{ canopy.event.plan_ready.plan_path }}';
const COMPUTED = 'echo ${{ canopy.event[canopy.event_name].task_path }}';

type Inputs = NonNullable<
  Parameters<typeof buildExpressionContext>[0]['inputs']
>;

function runs(condition: string, type: string, inputs: Inputs = {}): boolean {
  const context = buildExpressionContext({ inputs });
  context.canopy.event_name = type;
  return evaluateCondition(condition, context);
}

type PipelineJob = Pipeline['jobs'][string];
type PipelineStep = PipelineJob['steps'][number];

interface Setup {
  on: string;
  if?: string | boolean;
  run?: string;
  step?: Partial<PipelineStep>;
  job?: Partial<PipelineJob>;
  needed?: string;
  env?: Pipeline['env'];
}

function workflow(setup: Setup): Pipeline {
  const step = {
    id: 'one',
    run: setup.run ?? 'echo one',
    ...(setup.if !== undefined && { if: setup.if }),
    ...setup.step,
  };
  const pipeline = {
    name: 'Fixture',
    on: Object.fromEntries(setup.on.split(' ').map((type) => [type, {}])),
    ...(setup.env && { env: setup.env }),
    jobs: {
      first: {
        steps: [{ id: 'build', run: 'echo build' }],
        ...(setup.needed && { if: setup.needed }),
      },
      other: { steps: [{ run: 'echo other' }] },
      main: {
        needs: 'first',
        steps: [
          step,
          { id: 'two', run: 'echo two' },
          { id: 'three', run: 'echo three' },
        ],
        ...setup.job,
      },
    },
  };
  return parsePipelineText(JSON.stringify({ pipeline }));
}

const kind = (result: WorkflowDesignerEditResult): string =>
  result.ok ? 'ok' : result.refusal.kind;
const setCondition = (
  setup: Setup,
  condition: string | undefined,
  index = 0,
): string =>
  kind(
    setWorkflowStepCondition(
      workflow(setup),
      'main',
      index,
      condition,
      OPTIONS,
    ),
  );
function setEntries(setup: Setup, entries: WorkflowManualEntry[]): string {
  const result = setManualEntries(workflow(setup), entries, {
    scheduled: false,
    expressionRoots: ROOTS,
  });
  return result.ok ? 'ok' : result.refusal.kind;
}

it('reads every condition in the bundled workflows, and writing it back changes nothing', () => {
  const filters: unknown[] = [];
  for (const { file, pipeline } of corpus)
    for (const job of Object.values(pipeline.jobs))
      for (const text of [job.if, ...job.steps.map((step) => step.if)]) {
        if (typeof text !== 'string') continue;
        expect([text, parsesAsCondition(text)]).toEqual([text, true]);
        const view = readWorkflowCondition(text, ROOTS);
        expect(writeWorkflowCondition(view, 'canopy')).toBe(text);
        if (file.endsWith('implementation-autopilot.yaml') && view.entries)
          filters.push(view.entries);
      }
  expect(filters.length).toBeGreaterThanOrEqual(2);
  for (const entries of filters) expect(entries).toEqual(['new-task']);
});

it.each<
  [WorkflowRule['value'], WorkflowRule['operator'], string, Inputs, Inputs]
>([
  ['inputs.mode', 'is', 'fast', { mode: 'fast' }, { mode: 'slow' }],
  ['inputs.mode', 'is-not', 'fast', { mode: 'slow' }, { mode: 'fast' }],
  ['inputs.list', 'contains', 'b', { list: 'abc' }, { list: 'ac' }],
  ['inputs.count', 'greater-than', '3', { count: 4 }, { count: 3 }],
  ['inputs.name', 'is', "it's", { name: "it's" }, { name: 'its' }],
])(
  'writes the rule "%s %s %s" so the workflow follows it, and reads it back',
  (value, operator, literal, passing, failing) => {
    const rule: WorkflowRule = { value, operator, literal };
    const text = writeWorkflowRule(rule);
    if (text === null) throw new Error('not written');
    expect(runs(text, 'dispatch', passing)).toBe(true);
    expect(runs(text, 'dispatch', failing)).toBe(false);
    expect(readWorkflowRule(text)).toEqual(rule);
  },
);

it('leaves rules it can’t write or read as text', () => {
  const is = 'is' as const;
  for (const rule of [
    { value: 'inputs.n', operator: 'greater-than' as const, literal: 'many' },
    { value: 'steps[0]', operator: is, literal: 'x' },
    { value: 'inputs.q', operator: is, literal: `a'b"c` },
    { value: 'inputs.true', operator: is, literal: 'x' },
    { value: 'steps.null.outputs.ok', operator: is, literal: 'x' },
  ])
    expect([rule, writeWorkflowRule(rule)]).toEqual([rule, null]);
  expect(
    writeWorkflowRule({ value: 'inputs.trueish', operator: is, literal: 'x' }),
  ).toBe("inputs.trueish == 'x'");
  const text = "inputs.mode=='fast'";
  expect(readWorkflowRule(text)).toBeNull();
  expect(readWorkflowCondition(text, ROOTS).rest).toEqual({
    kind: 'text',
    text,
  });
});

it('writes entry filters that let a step run only for their entries', () => {
  const rest = "inputs.mode == 'a' || inputs.mode == 'b'";
  for (const entries of [
    ['run'],
    ['approved-plan', 'new-task'],
    ['run', 'new-task'],
  ] satisfies WorkflowManualEntry[][])
    for (const extra of [null, rest]) {
      const text = writeEntryCondition(entries, extra, 'canopy') ?? '';
      for (const [entry, type] of Object.entries(TYPE_OF))
        expect([entry, runs(text, type, { mode: 'b' })]).toEqual([
          entry,
          entries.some((each) => each === entry),
        ]);
      expect(readEntryCondition(text, ROOTS)).toEqual({
        entries,
        rest: extra,
        root: 'canopy',
      });
    }
  const throwing =
    writeEntryCondition(
      ['new-task'],
      'parseJson(inputs.payload).ok == true',
      'canopy',
    ) ?? '';
  expect(runs(throwing, 'dispatch', { payload: '{invalid' })).toBe(false);
  expect(runs(throwing, 'task_ready', { payload: '{"ok":true}' })).toBe(true);
});

it('keeps a switched-off step off when an entry filter is added beside it', () => {
  expect([false, 3, undefined].map(readStepCondition)).toEqual([
    'false',
    '3',
    '',
  ]);
  const text = writeWorkflowCondition(
    { entries: ['run'], rest: { kind: 'text', text: 'false' } },
    'canopy',
  );
  expect(text).toBe(`${RUN} && (false)`);
  expect(runs(text ?? '', 'dispatch')).toBe(false);
});

it('changes only the condition, and nothing when it is the same', () => {
  const pipeline = workflow({ on: 'dispatch' });
  const condition = "steps.one.outputs.ok == 'yes'";
  const set = (from: Pipeline, text: string | undefined): Pipeline => {
    const result = setWorkflowStepCondition(from, 'main', 2, text, OPTIONS);
    if (!result.ok) throw new Error(`refused: ${result.refusal.kind}`);
    return result.pipeline;
  };
  const next = set(pipeline, condition);
  const expected = structuredClone(pipeline);
  const step = expected.jobs.main?.steps[2];
  if (step) step.if = condition;
  expect(next).toEqual(expected);
  expect(set(next, condition)).toBe(next);
  expect(set(next, undefined)).toEqual(pipeline);
});

it.each([
  ["steps.three.outputs.ok == 'yes'", 'reads-later'],
  ["steps.two.outputs.ok == 'yes'", 'reads-later'],
  ["steps.nope.outputs.ok == 'yes'", 'reads-missing'],
  ["needs.other.outputs.ok == 'yes'", 'reads-other-job'],
  ["needs.first.outputs.ok == 'yes'", 'ok'],
  ["steps['one'].outputs.ok == 'yes'", 'ok'],
  ["steps[inputs.which].outputs.ok == 'yes'", 'computed-read'],
  ["inputs.a == 'x' && ((inputs.b == 'x')", 'unparsed'],
])('answers the second step condition %s with %s', (condition, answer) => {
  expect(setCondition({ on: 'dispatch' }, condition, 1)).toBe(answer);
});

it('keeps a read the step already had', () => {
  const had = "steps.two.outputs.ok == 'yes'";
  expect(
    setCondition({ on: 'dispatch', if: had }, `${had} && inputs.go == 'y'`),
  ).toBe('ok');
});

const RUN_TASK = 'dispatch task_ready';
const ALL = 'dispatch plan_ready task_ready';
const env = { TASK_PATH: '${{ canopy.event.task_ready.task_path }}' };
const COMPUTED_FILTER = "canopy['event_name'] == 'task_ready'";

it.each<[string, Setup, string | undefined, string]>([
  ['an entry that is off', { on: 'plan_ready task_ready' }, RUN, 'entry-off'],
  ['an entry that is on', { on: 'plan_ready task_ready' }, PLAN, 'ok'],
  [
    'an entry already off when the step used it',
    { on: 'dispatch plan_ready', if: either(RUN, TASK) },
    TASK,
    'entry-off',
  ],
  [
    'more entries than have the data it reads',
    { on: 'plan_ready task_ready', if: TASK, run: TASK_PATH },
    either(PLAN, TASK),
    'entry-data',
  ],
  [
    'any entry though it reads task data',
    { on: RUN_TASK, if: TASK, run: TASK_PATH },
    undefined,
    'entry-data',
  ],
  [
    'any entry though it already ran without that data',
    { on: ALL, if: either(RUN, TASK), run: TASK_PATH },
    undefined,
    'ok',
  ],
  [
    'one more rule on the same entry',
    { on: RUN_TASK, if: TASK, run: TASK_PATH },
    `${TASK} && (inputs.go == 'y')`,
    'ok',
  ],
  [
    'on again though it reads task data',
    { on: RUN_TASK, if: false, run: TASK_PATH },
    undefined,
    'entry-data',
  ],
  ['on again', { on: RUN_TASK, if: false }, undefined, 'ok'],
  ...['false', '0', 'null', "''", "contains('a', 'b')"].map(
    (rest): [string, Setup, string, string] => [
      `on for Run after ${rest} kept it off`,
      { on: RUN_TASK, if: `${RUN} && (${rest})`, run: TASK_PATH },
      RUN,
      'entry-data',
    ],
  ),
  [
    'an entry its job skips',
    { on: RUN_TASK, job: { if: either(RUN, PLAN) } },
    TASK,
    'entry-job',
  ],
  [
    'an entry its job partly allows',
    { on: RUN_TASK, job: { if: either(RUN, PLAN) } },
    either(RUN, TASK),
    'ok',
  ],
  [
    'an entry a needed job skips',
    { on: ALL, needed: either(RUN, TASK) },
    PLAN,
    'entry-job',
  ],
  [
    'an entry when another workflow can call it',
    { on: 'dispatch plan_ready workflow' },
    PLAN,
    'entry-from-workflow',
  ],
  [
    'an input when another workflow can call it',
    { on: 'dispatch plan_ready workflow' },
    "inputs.go == 'y'",
    'ok',
  ],
  ...[TASK, false].map((from): [string, Setup, undefined, string] => [
    `any caller after ${String(from)}, though it reads task data`,
    { on: 'workflow', if: from, run: TASK_PATH },
    undefined,
    'entry-data-workflow',
  ]),
  ['any caller', { on: 'workflow', if: TASK }, undefined, 'ok'],
  [
    'any entry though its job hands it task data',
    { on: RUN_TASK, if: TASK, job: { env } },
    undefined,
    'entry-data',
  ],
  [
    'any entry when it replaces that data',
    {
      on: RUN_TASK,
      if: TASK,
      job: { env },
      step: { env: { TASK_PATH: 'fixed' } },
    },
    undefined,
    'ok',
  ],
  [
    'any entry when only the workflow holds task data',
    { on: RUN_TASK, if: TASK, env },
    undefined,
    'ok',
  ],
  [
    'any entry though it computes which data it reads',
    { on: RUN_TASK, if: TASK, run: COMPUTED },
    undefined,
    'context',
  ],
  [
    'any entry when only its name shows task data',
    { on: RUN_TASK, if: TASK, step: { name: TASK_PATH } },
    undefined,
    'ok',
  ],
  [
    'away from a check Settings can’t follow',
    { on: RUN_TASK, if: COMPUTED_FILTER },
    "inputs.x == 'y'",
    'context',
  ],
  [
    'an entry under a job check Settings can’t follow',
    { on: RUN_TASK, job: { if: COMPUTED_FILTER } },
    TASK,
    'context',
  ],
  [
    'an entry under a needed job’s check Settings can’t follow',
    { on: RUN_TASK, needed: COMPUTED_FILTER },
    TASK,
    'context',
  ],
])('setting a step to %s', (_title, setup, condition, answer) => {
  expect(setCondition(setup, condition)).toBe(answer);
});

it('refuses a condition that checks how the run started in a form Settings doesn’t write', () => {
  for (const condition of [
    COMPUTED_FILTER,
    "canopy[('event_name')] == 'task_ready'",
    "'task_ready' == canopy.event_name",
    `${TASK} || inputs.x == 'y'`,
    "contains(canopy.event_name, 'ready')",
    '!canopy.event.task_ready.task_path',
    "toJson(canopy.event.task_ready.task_path) != ''",
    'success() && canopy.event.task_ready.task_path',
    'canopy.event[canopy.event_name].task_path',
    'canopy',
  ])
    expect([condition, setCondition({ on: RUN_TASK }, condition)]).toEqual([
      condition,
      'context',
    ]);
  const quoted = "inputs.a != 'canopy.event.task_ready.task_path'";
  expect(setCondition({ on: RUN_TASK }, quoted)).toBe('ok');
});

it('finds what an expression reads about the run in any spelling, failing closed', () => {
  const none = { eventName: false, data: [], unknown: false };
  const task = { ...none, data: ['new-task'] };
  const unknown = { unknown: true };
  for (const [expression, expected] of [
    ['canopy.event.task_ready.task_path', task],
    ["canopy['\\event'].task_ready.x", task],
    ["canopy['event']['plan_ready'].x", { ...none, data: ['approved-plan'] }],
    [TASK, { ...none, eventName: true }],
    ["inputs.a == 'canopy.event.task_ready'", none],
    ['inputs.canopy.event.task_ready', none],
    ["inputs['canopy event_name']", none],
    ["canopy[('event')].task_ready.x", unknown],
    ['canopy.event[canopy.event_name].x', unknown],
    ['toJson(canopy.event)', unknown],
    ['toJson(canopy)', unknown],
    ["'unterminated", unknown],
  ] as const) {
    const use = contextUse(expression, ROOTS);
    expect([expression, { ...use, data: [...use.data] }]).toEqual([
      expression,
      expect.objectContaining(expected),
    ]);
  }
  for (const [text, expected] of [
    ['a ${{ x }} b ${{y}}', ['x', 'y']],
    ['${{ x\n}} ${{ y }}', ['x', 'y']],
    ['${{\n  a.b\n  || c\n}}', []],
    ['${{ a\n b ${{ c }}', ['c']],
  ] as const)
    expect([text, templateExpressions(text)]).toEqual([text, expected]);
});

it('reads very long steps and wide jobs quickly', () => {
  const started = Date.now();
  expect(
    templateContextUse({ run: TASK_PATH.repeat(100_000) }, ROOTS).data,
  ).toEqual(new Set(['new-task']));
  templateExpressions('${{ '.repeat(100_000));
  templateExpressions(`${'${{ a\n'.repeat(100_000)}}}`);
  templateExpressions(`${'${{   '.repeat(100_000)}a\n}}`);
  const numbers = Array.from({ length: 1000 }, (_, index) => String(index));
  const wide = workflow({
    on: 'task_ready',
    job: {
      env: Object.fromEntries(
        numbers.map((n) => [`K${n}`, `\${{ canopy.event.task_ready.v${n} }}`]),
      ),
      steps: numbers.map((n) => ({ id: `s${n}`, run: 'echo s' })),
    },
  });
  expect(projectWorkflowTrigger(wide, ROOTS).entryData).toHaveLength(1000);
  expect(Date.now() - started).toBeLessThan(5000);
});

it.each<[string, Setup, WorkflowManualEntry[], string]>([
  [
    'dropping an entry a step still has another for',
    { on: ALL, if: either(PLAN, TASK) },
    ['run', 'approved-plan'],
    'ok',
  ],
  [
    'dropping the only entry a step runs from',
    { on: ALL, if: `${PLAN} && (inputs.go == 'y')` },
    ['run', 'new-task'],
    'entry-used',
  ],
  ...[
    "canopy['event_name'] == 'dispatch'",
    'canopy.event.task_ready.task_path',
    `${RUN} || !success()`,
  ].map((condition): [string, Setup, WorkflowManualEntry[], string] => [
    `dropping an entry around ${condition}`,
    { on: ALL, if: condition },
    ['run', 'approved-plan'],
    'entry-read',
  ]),
  [
    'adding an entry around a check Settings can’t follow',
    { on: 'plan_ready task_ready', if: COMPUTED_FILTER, run: PLAN_PATH },
    ['run', 'approved-plan', 'new-task'],
    'entry-read',
  ],
  [
    'dropping an entry whose data a step reads',
    { on: RUN_TASK, run: TASK_PATH },
    ['run'],
    'entry-used',
  ],
  [
    'dropping an entry whose data only a skipped step reads',
    { on: RUN_TASK, if: RUN, run: TASK_PATH },
    ['run'],
    'ok',
  ],
  [
    'adding an entry without the data a step reads',
    { on: 'task_ready', run: TASK_PATH },
    ['run', 'new-task'],
    'entry-data',
  ],
  [
    'adding an entry the reading step skips',
    { on: 'task_ready', if: TASK, run: TASK_PATH },
    ['run', 'new-task'],
    'ok',
  ],
  [
    'adding an entry to a step that already ran without the data',
    { on: RUN_TASK, run: TASK_PATH },
    ['run', 'approved-plan', 'new-task'],
    'ok',
  ],
  [
    'dropping an entry when a step computes which data it reads',
    { on: RUN_TASK, run: COMPUTED },
    ['new-task'],
    'entry-read',
  ],
  [
    'dropping one of two whose data a step reads',
    { on: ALL, if: either(RUN, TASK), run: `${PLAN_PATH} ${TASK_PATH}` },
    ['run', 'approved-plan'],
    'entry-used',
  ],
  [
    'dropping the other, which the step never runs from',
    { on: ALL, if: either(RUN, TASK), run: `${PLAN_PATH} ${TASK_PATH}` },
    ['run', 'new-task'],
    'ok',
  ],
  [
    'dropping every entry of a workflow others call',
    { on: 'dispatch workflow', run: TASK_PATH },
    [],
    'ok',
  ],
  ...(['job', 'needed'] as const).flatMap(
    (where): [string, Setup, WorkflowManualEntry[], string][] => {
      const gate = either(RUN, TASK);
      const setup = {
        on: ALL,
        if: either(PLAN, TASK),
        ...(where === 'job' ? { job: { if: gate } } : { needed: gate }),
      };
      const both = `the one entry a step shares with its ${where} gate`;
      return [
        [`dropping ${both}`, setup, ['run', 'approved-plan'], 'entry-used'],
        [`keeping ${both}`, setup, ['run', 'new-task'], 'ok'],
      ];
    },
  ),
  [
    'adding an entry without the data the job hands its step',
    { on: 'task_ready', job: { env } },
    ['run', 'new-task'],
    'entry-data',
  ],
  [
    'adding an entry when only the workflow holds the data',
    { on: 'task_ready', env },
    ['run', 'new-task'],
    'ok',
  ],
  ...[
    ['success()', 'ok'],
    ['(success())', 'ok'],
    ["success() || inputs.force == 'y'", 'entry-data'],
  ].map(
    ([condition, answer]): [string, Setup, WorkflowManualEntry[], string] => [
      `adding an entry a needed job skips, under ${condition}`,
      {
        on: 'task_ready',
        run: TASK_PATH,
        needed: TASK,
        job: { if: condition },
      },
      ['run', 'new-task'],
      answer ?? '',
    ],
  ),
])('%s', (_title, setup, entries, answer) => {
  expect(setEntries(setup, entries)).toBe(answer);
});

it('accepts exactly the conditions a run can evaluate', () => {
  const context = buildExpressionContext({});
  const evaluates = (expression: string): boolean => {
    try {
      evaluateExpression(expression, context);
      return true;
    } catch {
      return false;
    }
  };
  const answers = [
    "contains(inputs.a, 'x') && !(inputs.b > 2)",
    `${either(RUN, TASK)} && (inputs.a != '')`,
    "canopy['event'].task_ready.task_path",
    'success() || failure()',
    "join(inputs.list, ', ') == 'a, b'",
    'inputs.a <= 3 && inputs.b >= 1.5',
    "inputs.a == 'x",
    'inputs.a ==',
    'inputs.',
    'inputs.true',
    '(inputs.a',
    "contains(inputs.a, 'x'",
    'inputs.a $ 2',
    '&& inputs.a',
    '${{ true }}',
    "inputs.constructor == 'yes'",
  ].map((text) => [text, parsesAsCondition(text), evaluates(text)] as const);
  expect(answers.filter(([, parses, runs]) => parses !== runs)).toEqual([]);
  expect(new Set(answers.map(([, parses]) => parses)).size).toBe(2);
});
