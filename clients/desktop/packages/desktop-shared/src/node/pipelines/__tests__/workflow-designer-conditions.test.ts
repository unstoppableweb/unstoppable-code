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
// The corpus golden renders the brand's expression root as `canopy`.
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

const kind = (result: WorkflowDesignerEditResult): string =>
  result.ok ? 'ok' : result.refusal.kind;

function applied(result: WorkflowDesignerEditResult): Pipeline {
  if (!result.ok) throw new Error(`refused: ${result.refusal.kind}`);
  return result.pipeline;
}

const TYPE_OF: Readonly<Record<WorkflowManualEntry, string>> = {
  run: 'dispatch',
  'approved-plan': 'plan_ready',
  'new-task': 'task_ready',
};

type Inputs = NonNullable<
  Parameters<typeof buildExpressionContext>[0]['inputs']
>;

/** Whether `condition` runs for an event of `type`, with `inputs`. */
function runs(condition: string, type: string, inputs: Inputs = {}): boolean {
  const context = buildExpressionContext({ inputs });
  context.canopy.event_name = type;
  return evaluateCondition(condition, context);
}

function fixture(on: string, steps: string, extraJobs = ''): Pipeline {
  return parsePipelineText(`pipeline:
  name: Fixture
  on: ${on}
  jobs:
    first:
      steps:
        - id: build
          run: echo build
    main:
      needs: first
      steps:
${steps}
${extraJobs}`);
}

const PLAIN_STEPS = `        - id: one
          run: echo one
        - id: two
          run: echo two
        - id: three
          run: echo three`;

describe('workflow designer step conditions (CAN-7836)', () => {
  it('reads every corpus condition, and writing it back changes nothing', () => {
    let read = 0;
    let filters = 0;
    for (const { pipeline } of corpus) {
      for (const job of Object.values(pipeline.jobs)) {
        for (const step of job.steps) {
          const text: unknown = step.if;
          if (typeof text !== 'string') continue;
          const view = readWorkflowCondition(text, ROOTS);
          expect(writeWorkflowCondition(view, 'canopy')).toBe(text);
          if (view.rest.kind === 'rule') read += 1;
          if (view.entries !== null) filters += 1;
        }
      }
    }
    // Autopilot's task-only planning steps read as entry filters.
    expect(filters).toBeGreaterThan(0);
    expect(read + filters).toBeGreaterThan(0);
  });

  it('reads autopilot’s task-only steps as New task', () => {
    const autopilot = corpus.find(({ file }) =>
      file.endsWith('implementation-autopilot.yaml'),
    )?.pipeline;
    if (!autopilot) throw new Error('autopilot missing');
    const taskOnly = Object.values(autopilot.jobs)
      .flatMap((job) => job.steps)
      .filter((step) => typeof step.if === 'string')
      .map((step) => readWorkflowCondition(String(step.if), ROOTS))
      .filter((view) => view.entries !== null);
    expect(taskOnly.length).toBeGreaterThanOrEqual(2);
    for (const view of taskOnly) expect(view.entries).toEqual(['new-task']);
  });

  it('writes each rule so the executor evaluates it, and reads it back', () => {
    const cases: [WorkflowRule, Inputs, boolean][] = [
      [
        { value: 'inputs.mode', operator: 'is', literal: 'fast' },
        { mode: 'fast' },
        true,
      ],
      [
        { value: 'inputs.mode', operator: 'is', literal: 'fast' },
        { mode: 'slow' },
        false,
      ],
      [
        { value: 'inputs.mode', operator: 'is-not', literal: 'fast' },
        { mode: 'slow' },
        true,
      ],
      [
        { value: 'inputs.list', operator: 'contains', literal: 'b' },
        { list: 'abc' },
        true,
      ],
      [
        { value: 'inputs.count', operator: 'greater-than', literal: '3' },
        { count: 4 },
        true,
      ],
      [
        { value: 'inputs.count', operator: 'greater-than', literal: '3' },
        { count: 2 },
        false,
      ],
      [
        { value: 'inputs.name', operator: 'is', literal: "it's" },
        { name: "it's" },
        true,
      ],
    ];
    for (const [rule, inputs, expected] of cases) {
      const text = writeWorkflowRule(rule);
      if (text === null) throw new Error('not written');
      expect(runs(text, 'dispatch', inputs)).toBe(expected);
      expect(readWorkflowRule(text)).toEqual(rule);
    }
  });

  it('leaves rules it can’t write to raw text', () => {
    expect(
      writeWorkflowRule({
        value: 'inputs.n',
        operator: 'greater-than',
        literal: 'many',
      }),
    ).toBeNull();
    expect(
      writeWorkflowRule({ value: 'steps[0]', operator: 'is', literal: 'x' }),
    ).toBeNull();
    expect(
      writeWorkflowRule({
        value: 'inputs.q',
        operator: 'is',
        literal: `a'b"c`,
      }),
    ).toBeNull();
    // `true`, `false` and `null` are literals to the executor, not names.
    expect(
      writeWorkflowRule({ value: 'inputs.true', operator: 'is', literal: 'x' }),
    ).toBeNull();
    expect(
      writeWorkflowRule({
        value: 'steps.null.outputs.ok',
        operator: 'is',
        literal: 'x',
      }),
    ).toBeNull();
    expect(
      writeWorkflowRule({
        value: 'inputs.trueish',
        operator: 'is',
        literal: 'x',
      }),
    ).toBe("inputs.trueish == 'x'");
    // Spacing the builder doesn't write reads as text, so it isn't rewritten.
    expect(readWorkflowRule("inputs.mode=='fast'")).toBeNull();
    expect(readWorkflowCondition("inputs.mode=='fast'", ROOTS).rest).toEqual({
      kind: 'text',
      text: "inputs.mode=='fast'",
    });
  });

  it('writes entry filters the executor runs only for their entries', () => {
    const sets: WorkflowManualEntry[][] = [
      ['run'],
      ['approved-plan'],
      ['new-task'],
      ['approved-plan', 'new-task'],
      ['run', 'new-task'],
    ];
    for (const entries of sets) {
      for (const rest of [null, "inputs.mode == 'a' || inputs.mode == 'b'"]) {
        const text = writeEntryCondition(entries, rest, 'canopy');
        if (text === undefined) throw new Error('no condition');
        for (const entry of ['run', 'approved-plan', 'new-task'] as const) {
          // The rest's `||` never widens the filter.
          expect(runs(text, TYPE_OF[entry], { mode: 'b' })).toBe(
            entries.includes(entry),
          );
        }
        expect(readEntryCondition(text, ROOTS)).toEqual({
          entries,
          rest,
          root: 'canopy',
        });
      }
    }
    // Excluded entries short-circuit && so a throwing RHS does not fail skipped runs.
    const throwingRest = writeEntryCondition(
      ['new-task'],
      'parseJson(inputs.payload).ok == true',
      'canopy',
    );
    if (throwingRest === undefined) throw new Error('no condition');
    expect(runs(throwingRest, 'dispatch', { payload: '{invalid' })).toBe(false);
    expect(runs(throwingRest, 'task_ready', { payload: '{"ok":true}' })).toBe(
      true,
    );
  });

  it('applies a condition that reads an earlier step and writes only `if`', () => {
    const pipeline = fixture('dispatch', PLAIN_STEPS);
    const next = applied(
      setWorkflowStepCondition(
        pipeline,
        'main',
        2,
        "steps.one.outputs.ok == 'yes'",
        OPTIONS,
      ),
    );
    expect(next.jobs.main?.steps[2]).toEqual({
      ...pipeline.jobs.main?.steps[2],
      if: "steps.one.outputs.ok == 'yes'",
    });
    expect({
      ...next,
      jobs: { ...next.jobs, main: pipeline.jobs.main },
    }).toEqual(pipeline);
    // Clearing it removes the key.
    const cleared = applied(
      setWorkflowStepCondition(next, 'main', 2, undefined, OPTIONS),
    );
    expect(cleared.jobs.main?.steps[2]).toEqual(pipeline.jobs.main?.steps[2]);
  });

  it('refuses a condition whose reads don’t resolve where the step runs', () => {
    const pipeline = fixture(
      'dispatch',
      PLAIN_STEPS,
      `    other:
      steps:
        - run: echo other`,
    );
    const set = (condition: string): string =>
      kind(setWorkflowStepCondition(pipeline, 'main', 1, condition, OPTIONS));
    expect(set("steps.three.outputs.ok == 'yes'")).toBe('reads-later');
    expect(set("steps.two.outputs.ok == 'yes'")).toBe('reads-later');
    expect(set("steps.nope.outputs.ok == 'yes'")).toBe('reads-missing');
    expect(set("needs.other.outputs.ok == 'yes'")).toBe('reads-other-job');
    expect(set("needs.first.outputs.ok == 'yes'")).toBe('ok');
    expect(set("steps['one'].outputs.ok == 'yes'")).toBe('ok');
    expect(set("steps[inputs.which].outputs.ok == 'yes'")).toBe(
      'computed-read',
    );
  });

  it('keeps a read the step already had', () => {
    const pipeline = fixture(
      'dispatch',
      `        - id: one
          if: steps.two.outputs.ok == 'yes'
          run: echo one
        - id: two
          run: echo two`,
    );
    // It read a later step before; adding a rule beside it keeps that read.
    expect(
      kind(
        setWorkflowStepCondition(
          pipeline,
          'main',
          0,
          "steps.two.outputs.ok == 'yes' && inputs.go == 'y'",
          OPTIONS,
        ),
      ),
    ).toBe('ok');
  });

  it('refuses entry filters the workflow can’t honour', () => {
    const both = fixture(
      '\n    plan_ready: {}\n    task_ready: {}',
      `        - id: plan
          if: canopy.event_name == 'task_ready'
          uses: builtin/agent-prompt
          with:
            prompt_file: \${{ canopy.event.task_ready.task_path }}
        - id: other
          run: echo other`,
    );
    const set = (index: number, condition: string | undefined): string =>
      kind(setWorkflowStepCondition(both, 'main', index, condition, OPTIONS));
    // An entry the workflow doesn't start from.
    expect(set(1, "canopy.event_name == 'dispatch'")).toBe('entry-off');
    // Widening a step that reads the task file to an approved plan.
    expect(
      set(
        0,
        "(canopy.event_name == 'plan_ready' || canopy.event_name == 'task_ready')",
      ),
    ).toBe('entry-data');
    expect(set(0, undefined)).toBe('entry-data');
    // Narrowing, or keeping the entry and adding a rule, is fine.
    expect(
      set(0, "canopy.event_name == 'task_ready' && (inputs.go == 'y')"),
    ).toBe('ok');
    expect(set(1, "canopy.event_name == 'plan_ready'")).toBe('ok');

    // An entry the step already runs from stays when another is added,
    // even after the trigger turned it off, but not alone.
    const turnedOff = fixture(
      '\n    dispatch: {}\n    plan_ready: {}',
      `        - id: plan
          if: canopy.event_name == 'task_ready'
          run: echo plan`,
    );
    const runOrTask = applied(
      setWorkflowStepCondition(
        turnedOff,
        'main',
        0,
        "(canopy.event_name == 'dispatch' || canopy.event_name == 'task_ready')",
        OPTIONS,
      ),
    );
    expect(
      kind(
        setWorkflowStepCondition(
          runOrTask,
          'main',
          0,
          "canopy.event_name == 'task_ready'",
          OPTIONS,
        ),
      ),
    ).toBe('entry-off');

    // The step, its job and the trigger must share one entry that's on.
    const jobBoth = fixture(
      '\n    dispatch: {}\n    task_ready: {}',
      PLAIN_STEPS,
    );
    const jobMain = jobBoth.jobs.main;
    if (jobMain === undefined) throw new Error('main');
    const runOrPlan: Pipeline = {
      ...jobBoth,
      jobs: {
        ...jobBoth.jobs,
        main: {
          ...jobMain,
          if: "(canopy.event_name == 'dispatch' || canopy.event_name == 'plan_ready')",
        },
      },
    };
    const underJob = (condition: string): string =>
      kind(setWorkflowStepCondition(runOrPlan, 'main', 0, condition, OPTIONS));
    expect(underJob("canopy.event_name == 'task_ready'")).toBe('entry-job');
    expect(
      underJob(
        "(canopy.event_name == 'dispatch' || canopy.event_name == 'task_ready')",
      ),
    ).toBe('ok');

    // Another workflow can start it: a filter can't be written, and a step
    // that reads event data can't lose one.
    const fromWorkflow = fixture(
      '\n    dispatch: {}\n    plan_ready: {}\n    workflow: {}',
      PLAIN_STEPS,
    );
    expect(
      kind(
        setWorkflowStepCondition(
          fromWorkflow,
          'main',
          0,
          "canopy.event_name == 'plan_ready'",
          OPTIONS,
        ),
      ),
    ).toBe('entry-from-workflow');
    expect(
      kind(
        setWorkflowStepCondition(
          fromWorkflow,
          'main',
          0,
          "inputs.go == 'y'",
          OPTIONS,
        ),
      ),
    ).toBe('ok');
    const child = fixture(
      'workflow',
      `        - id: plan
          if: canopy.event_name == 'task_ready'
          run: echo \${{ canopy.event.task_ready.task_path }}
        - id: other
          if: canopy.event_name == 'task_ready'
          run: echo other`,
    );
    expect(
      kind(setWorkflowStepCondition(child, 'main', 0, undefined, OPTIONS)),
    ).toBe('entry-data-workflow');
    expect(
      kind(setWorkflowStepCondition(child, 'main', 1, undefined, OPTIONS)),
    ).toBe('ok');
    // So is one switched off with `false`: clearing it there starts runs
    // another workflow starts.
    const childOff = fixture(
      'workflow',
      `        - id: plan
          if: false
          run: echo \${{ canopy.event.task_ready.task_path }}
        - id: other
          if: false
          run: echo other`,
    );
    expect(
      kind(setWorkflowStepCondition(childOff, 'main', 0, undefined, OPTIONS)),
    ).toBe('entry-data-workflow');
    expect(
      kind(setWorkflowStepCondition(childOff, 'main', 1, undefined, OPTIONS)),
    ).toBe('ok');

    // So did one whose entry filter sits beside `false`.
    const filteredOff = fixture(
      '\n    dispatch: {}\n    task_ready: {}',
      `        - id: plan
          if: canopy.event_name == 'dispatch' && (false)
          run: echo \${{ canopy.event.task_ready.task_path }}
        - id: other
          if: canopy.event_name == 'dispatch' && (false)
          run: echo other`,
    );
    const clearRest = (index: number): string =>
      kind(
        setWorkflowStepCondition(
          filteredOff,
          'main',
          index,
          "canopy.event_name == 'dispatch'",
          OPTIONS,
        ),
      );
    expect(clearRest(0)).toBe('entry-data');
    expect(clearRest(1)).toBe('ok');
    // Any rest that reads nothing may switch the step off, not only `false`.
    for (const rest of ['0', 'null', "''", '(0)', "contains('a', 'b')"]) {
      const constant = fixture(
        '\n    dispatch: {}\n    task_ready: {}',
        `        - id: plan
          if: ${JSON.stringify(`canopy.event_name == 'dispatch' && (${rest})`)}
          run: echo \${{ canopy.event.task_ready.task_path }}`,
      );
      expect([
        rest,
        kind(
          setWorkflowStepCondition(
            constant,
            'main',
            0,
            "canopy.event_name == 'dispatch'",
            OPTIONS,
          ),
        ),
      ]).toEqual([rest, 'entry-data']);
    }

    // A step that already runs from an entry without the data it reads can
    // run from another such entry.
    const tolerant = fixture(
      '\n    dispatch: {}\n    plan_ready: {}\n    task_ready: {}',
      `        - id: plan
          if: (canopy.event_name == 'dispatch' || canopy.event_name == 'task_ready')
          run: echo \${{ canopy.event.task_ready.task_path }}`,
    );
    expect(
      kind(setWorkflowStepCondition(tolerant, 'main', 0, undefined, OPTIONS)),
    ).toBe('ok');

    // A step switched off with `false` ran from no entry, so turning it back
    // on is checked against the event data it reads.
    const off = fixture(
      '\n    dispatch: {}\n    task_ready: {}',
      `        - id: plan
          if: false
          run: echo \${{ canopy.event.task_ready.task_path }}
        - id: other
          if: false
          run: echo other`,
    );
    expect(
      kind(setWorkflowStepCondition(off, 'main', 0, undefined, OPTIONS)),
    ).toBe('entry-data');
    expect(
      kind(setWorkflowStepCondition(off, 'main', 1, undefined, OPTIONS)),
    ).toBe('ok');
  });

  it('refuses a condition that checks the run context in a form Settings doesn’t write', () => {
    const pipeline = fixture(
      '\n    dispatch: {}\n    task_ready: {}',
      `        - id: one
          run: echo one
        - id: two
          if: canopy['event_name'] == 'task_ready'
          run: echo two`,
    );
    for (const condition of [
      "canopy['event_name'] == 'task_ready'",
      "canopy[('event_name')] == 'task_ready'",
      "'task_ready' == canopy.event_name",
      "canopy.event_name == 'task_ready' || inputs.x == 'y'",
      "contains(canopy.event_name, 'ready')",
      'canopy.event.task_ready.task_path',
      '!canopy.event.task_ready.task_path',
      "toJson(canopy.event.task_ready.task_path) != ''",
      'success() && canopy.event.task_ready.task_path',
      'canopy.event[canopy.event_name].task_path',
      'canopy',
    ])
      expect([
        condition,
        kind(setWorkflowStepCondition(pipeline, 'main', 0, condition, OPTIONS)),
      ]).toEqual([condition, 'context']);
    // A condition Settings can't read isn't edited in Settings either.
    expect(
      kind(
        setWorkflowStepCondition(
          pipeline,
          'main',
          1,
          "inputs.x == 'y'",
          OPTIONS,
        ),
      ),
    ).toBe('context');
    // Words inside a literal read nothing.
    expect(
      kind(
        setWorkflowStepCondition(
          pipeline,
          'main',
          0,
          "inputs.a != 'canopy.event.task_ready.task_path'",
          OPTIONS,
        ),
      ),
    ).toBe('ok');
    // Nor can a step's filter change under a job whose condition Settings
    // can't read.
    const main = pipeline.jobs.main;
    if (main === undefined) throw new Error('main');
    const contextJob: Pipeline = {
      ...pipeline,
      jobs: {
        ...pipeline.jobs,
        main: { ...main, if: "canopy['event_name'] == 'task_ready'" },
      },
    };
    expect(
      kind(
        setWorkflowStepCondition(
          contextJob,
          'main',
          0,
          "canopy.event_name == 'task_ready'",
          OPTIONS,
        ),
      ),
    ).toBe('context');
  });

  it('reads what an expression reads of the run context in any spelling, failing closed', () => {
    const read = (
      expression: string,
    ): { eventName: boolean; data: string[]; unknown: boolean } => {
      const use = contextUse(expression, ROOTS);
      return {
        eventName: use.eventName,
        data: [...use.data].sort(),
        unknown: use.unknown,
      };
    };
    expect(read('canopy.event.task_ready.task_path')).toEqual({
      eventName: false,
      data: ['new-task'],
      unknown: false,
    });
    expect(read("canopy['event']['plan_ready'].plan_path").data).toEqual([
      'approved-plan',
    ]);
    expect(read("canopy['\\event'].task_ready.x").data).toEqual(['new-task']);
    expect(read("canopy[('event')].task_ready.x").unknown).toBe(true);
    expect(read('canopy.event[canopy.event_name].x').unknown).toBe(true);
    expect(read('toJson(canopy.event)').unknown).toBe(true);
    expect(read('toJson(canopy)').unknown).toBe(true);
    expect(read("canopy.event_name == 'x'").eventName).toBe(true);
    expect(read("inputs.a == 'canopy.event.task_ready'")).toEqual({
      eventName: false,
      data: [],
      unknown: false,
    });
    expect(read('inputs.canopy.event.task_ready').data).toEqual([]);
    expect(read("inputs['canopy event_name']").eventName).toBe(false);
    expect(read("'unterminated").unknown).toBe(true);

    // Templates are found as the executor finds them, in one pass.
    expect(templateExpressions('a ${{ x }} b ${{y}}')).toEqual(['x', 'y']);
    // Line breaks around an expression still interpolate; one inside it
    // leaves the template as text, and the executor tries the next opening.
    expect(templateExpressions('${{ x\n}} ${{ y }}')).toEqual(['x', 'y']);
    expect(templateExpressions('${{\n  a.b\n  || c\n}}')).toEqual([]);
    expect(
      templateExpressions('${{ a\n b ${{ canopy.event.task_ready.task_path }}'),
    ).toEqual(['canopy.event.task_ready.task_path']);
    // It finds what the executor's own pattern finds, for any text.
    // Steps interpolate their fields; nothing evaluates a step field whole.
    const executorTemplates = (value: string): string[] =>
      [...value.matchAll(/\$\{\{\s*(.*?)\s*\}\}/g)].map(
        (match) => match[1] ?? '',
      );
    const alphabet = ['$', '{', '}', ' ', '\n', ' ', 'a', '.', '${{', '}}'];
    let seed = 7;
    for (let round = 0; round < 5000; round += 1) {
      let text = '';
      for (let i = 0; i < 24; i += 1) {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        text += alphabet[seed % alphabet.length];
      }
      expect([text, templateExpressions(text)]).toEqual([
        text,
        executorTemplates(text),
      ]);
    }
    // Many templates in one field neither throw nor take long.
    const many = Date.now();
    expect(
      templateContextUse(
        { run: '${{ canopy.event.task_ready.task_path }}'.repeat(300000) },
        ROOTS,
      ).data,
    ).toEqual(new Set(['new-task']));
    expect(Date.now() - many).toBeLessThan(5000);
    const start = Date.now();
    templateExpressions('${{ '.repeat(100000));
    templateExpressions('${{ a }}'.repeat(50000));
    templateExpressions(`${'${{ a\n'.repeat(100000)}}}`);
    templateExpressions(`${'${{   '.repeat(100000)}a\n}}`);
    expect(Date.now() - start).toBeLessThan(1000);

    // Widening checks the event data templates read, in any spelling, and
    // nothing in a step's name or in text the executor prints as written.
    const widen = (run: string, name?: string): string =>
      kind(
        setWorkflowStepCondition(
          fixture(
            '\n    dispatch: {}\n    task_ready: {}',
            `        - id: plan
${name === undefined ? '' : `          name: ${name}\n`}          if: canopy.event_name == 'task_ready'
          run: ${run}`,
          ),
          'main',
          0,
          undefined,
          OPTIONS,
        ),
      );
    expect(widen("echo ${{ canopy['event'].task_ready.task_path }}")).toBe(
      'entry-data',
    );
    expect(widen("echo ${{ canopy[('event')].task_ready.task_path }}")).toBe(
      'context',
    );
    expect(widen('echo ${{ canopy.event[canopy.event_name].task_path }}')).toBe(
      'context',
    );
    expect(widen('"echo ${{\\n  canopy.event.task_ready.task_path\\n}}"')).toBe(
      'entry-data',
    );
    expect(widen('echo canopy.event.task_ready.task_path')).toBe('ok');
    expect(
      widen('echo plan', 'Plan ${{ canopy.event.task_ready.task_path }}'),
    ).toBe('ok');
  });

  it('lets the trigger turn off an entry no joined filter needs', () => {
    const pipeline = fixture(
      '\n    dispatch: {}\n    plan_ready: {}\n    task_ready: {}',
      PLAIN_STEPS,
    );
    const filtered = applied(
      setWorkflowStepCondition(
        applied(
          setWorkflowStepCondition(
            pipeline,
            'main',
            0,
            "(canopy.event_name == 'plan_ready' || canopy.event_name == 'task_ready')",
            OPTIONS,
          ),
        ),
        'main',
        1,
        "canopy.event_name == 'plan_ready' && (inputs.go == 'y')",
        OPTIONS,
      ),
    );
    const trigger = projectWorkflowTrigger(filtered, ROOTS);
    expect(trigger.entryReaders).toEqual([]);
    expect(trigger.entrySets.map(({ entries }) => entries)).toEqual([
      ['approved-plan', 'new-task'],
      ['approved-plan'],
    ]);
    const entries = (next: WorkflowManualEntry[]): string => {
      const result = setManualEntries(filtered, next, {
        scheduled: false,
        expressionRoots: ROOTS,
      });
      return result.ok ? 'ok' : result.refusal.kind;
    };
    // Run isn't named by any filter.
    expect(entries(['approved-plan', 'new-task'])).toBe('ok');
    // Step 1 runs only from an approved plan.
    expect(entries(['run', 'new-task'])).toBe('entry-used');
    // Step 0 keeps New task when Approved plan stays too.
    expect(entries(['run', 'approved-plan'])).toBe('ok');
  });

  it('changes no entry for a condition the card can’t follow', () => {
    for (const condition of [
      "canopy['event_name'] == 'dispatch'",
      'canopy.event.task_ready.task_path',
      '!canopy.event.task_ready.task_path',
      "canopy.event_name == 'dispatch' || !success()",
    ]) {
      const pipeline = fixture(
        '\n    dispatch: {}\n    plan_ready: {}\n    task_ready: {}',
        `        - id: one
          if: ${JSON.stringify(condition)}
          run: echo one`,
      );
      const result = setManualEntries(pipeline, ['run', 'approved-plan'], {
        scheduled: false,
        expressionRoots: ROOTS,
      });
      expect([condition, result.ok ? 'ok' : result.refusal.kind]).toEqual([
        condition,
        'entry-read',
      ]);
    }
  });

  it('keeps an entry a step’s templates need, and checks one turned on', () => {
    const entries = (
      pipeline: Pipeline,
      next: WorkflowManualEntry[],
    ): string => {
      const result = setManualEntries(pipeline, next, {
        scheduled: false,
        expressionRoots: ROOTS,
      });
      return result.ok ? 'ok' : result.refusal.kind;
    };
    const reads = (on: string, condition?: string): Pipeline =>
      fixture(
        on,
        `        - id: one
${condition === undefined ? '' : `          if: ${condition}\n`}          run: echo \${{ canopy.event.task_ready.task_path }}`,
      );
    // Its last entry with the data stays on.
    expect(
      entries(reads('\n    dispatch: {}\n    task_ready: {}'), ['run']),
    ).toBe('entry-used');
    // Turning on an entry that reaches it without the data is refused...
    expect(entries(reads('task_ready'), ['run', 'new-task'])).toBe(
      'entry-data',
    );
    // ...unless its filter keeps it from that entry.
    expect(
      entries(reads('task_ready', "canopy.event_name == 'task_ready'"), [
        'run',
        'new-task',
      ]),
    ).toBe('ok');
    // A step that already runs from an entry without the data meets it
    // missing already, so another such entry changes nothing it reads.
    expect(
      entries(reads('\n    dispatch: {}\n    task_ready: {}'), [
        'run',
        'approved-plan',
        'new-task',
      ]),
    ).toBe('ok');
    // Data read by a key worked out while it runs: no entry changes.
    const computed = fixture(
      '\n    dispatch: {}\n    task_ready: {}',
      `        - id: one
          run: echo \${{ canopy.event[canopy.event_name].task_path }}`,
    );
    expect(entries(computed, ['new-task'])).toBe('entry-read');
    // The filters and the data together: only New task is in all of them.
    const together = fixture(
      '\n    dispatch: {}\n    plan_ready: {}\n    task_ready: {}',
      `        - id: one
          if: (canopy.event_name == 'dispatch' || canopy.event_name == 'task_ready')
          run: echo \${{ canopy.event.plan_ready.plan_path }} \${{ canopy.event.task_ready.task_path }}`,
    );
    expect(entries(together, ['run', 'approved-plan'])).toBe('entry-used');
    expect(entries(together, ['run', 'new-task'])).toBe('ok');
    // Another workflow can start it: its runs reach every step.
    expect(
      entries(
        fixture(
          '\n    dispatch: {}\n    workflow: {}',
          `        - id: one
          run: echo \${{ canopy.event.task_ready.task_path }}`,
        ),
        [],
      ),
    ).toBe('ok');
  });

  it('turns no entry on around a condition the card can’t follow, and drops one no step can run from', () => {
    const options = { scheduled: false, expressionRoots: ROOTS };
    const kept = fixture(
      '\n    plan_ready: {}\n    task_ready: {}',
      `        - id: one
          if: canopy['event_name'] != 'task_ready'
          run: echo \${{ canopy.event.plan_ready.plan_path }}`,
    );
    const on = setManualEntries(
      kept,
      ['run', 'approved-plan', 'new-task'],
      options,
    );
    expect(on.ok ? 'ok' : on.refusal.kind).toBe('entry-read');
    // A Run-only step that mentions New task data can't run from New task,
    // so New task can go.
    const runOnly = fixture(
      '\n    dispatch: {}\n    task_ready: {}',
      `        - id: one
          if: canopy.event_name == 'dispatch'
          run: echo \${{ canopy.event.task_ready.task_path }}`,
    );
    const off = setManualEntries(runOnly, ['run'], options);
    expect(off.ok ? 'ok' : off.refusal.kind).toBe('ok');
  });

  it('follows needs: a job with no condition runs only where the jobs it needs ran', () => {
    const base = fixture(
      '\n    dispatch: {}\n    plan_ready: {}\n    task_ready: {}',
      `        - id: one
          if: (canopy.event_name == 'plan_ready' || canopy.event_name == 'task_ready')
          run: echo one`,
    );
    const first = base.jobs.first;
    if (first === undefined) throw new Error('first');
    const upstream = (condition: string): Pipeline => ({
      ...base,
      jobs: { ...base.jobs, first: { ...first, if: condition } },
    });
    const gated = upstream(
      "(canopy.event_name == 'dispatch' || canopy.event_name == 'task_ready')",
    );
    const entries = (next: WorkflowManualEntry[]): string => {
      const result = setManualEntries(gated, next, {
        scheduled: false,
        expressionRoots: ROOTS,
      });
      return result.ok ? 'ok' : result.refusal.kind;
    };
    // Only New task reaches the step: its filter and `first`'s share it.
    expect(entries(['run', 'approved-plan'])).toBe('entry-used');
    expect(entries(['run', 'new-task'])).toBe('ok');
    // The step's own filter can't leave New task out either.
    expect(
      kind(
        setWorkflowStepCondition(
          gated,
          'main',
          0,
          "canopy.event_name == 'plan_ready'",
          OPTIONS,
        ),
      ),
    ).toBe('entry-job');
    // Below a job whose condition Settings can't follow, nothing changes.
    expect(
      kind(
        setWorkflowStepCondition(
          upstream("canopy['event_name'] != 'plan_ready'"),
          'main',
          0,
          "canopy.event_name == 'task_ready'",
          OPTIONS,
        ),
      ),
    ).toBe('context');
  });

  it('reads the event data a step inherits through its job’s env, and not the workflow’s', () => {
    const withEnv = (
      on: string,
      condition: string | undefined,
      where: 'job' | 'pipeline',
      override = false,
    ): Pipeline => {
      const pipeline = fixture(
        on,
        `        - id: plan
${condition === undefined ? '' : `          if: ${condition}\n`}          run: echo "$TASK_PATH"${override ? '\n          env:\n            TASK_PATH: fixed' : ''}`,
      );
      const env = { TASK_PATH: '${{ canopy.event.task_ready.task_path }}' };
      const main = pipeline.jobs.main;
      if (main === undefined) throw new Error('main');
      return where === 'pipeline'
        ? { ...pipeline, env }
        : { ...pipeline, jobs: { ...pipeline.jobs, main: { ...main, env } } };
    };
    const both = '\n    dispatch: {}\n    task_ready: {}';
    const taskOnly = "canopy.event_name == 'task_ready'";
    const clear = (pipeline: Pipeline): string =>
      kind(setWorkflowStepCondition(pipeline, 'main', 0, undefined, OPTIONS));
    const turnOnRun = (pipeline: Pipeline): string => {
      const result = setManualEntries(pipeline, ['run', 'new-task'], {
        scheduled: false,
        expressionRoots: ROOTS,
      });
      return result.ok ? 'ok' : result.refusal.kind;
    };
    // The executor interpolates a job's `env` and passes it to each step.
    expect(clear(withEnv(both, taskOnly, 'job'))).toBe('entry-data');
    expect(turnOnRun(withEnv('task_ready', undefined, 'job'))).toBe(
      'entry-data',
    );
    // A step that sets the variable itself doesn't read the inherited one.
    expect(clear(withEnv(both, taskOnly, 'job', true))).toBe('ok');
    // The workflow's `env` reaches steps as written.
    expect(clear(withEnv(both, taskOnly, 'pipeline'))).toBe('ok');
    expect(turnOnRun(withEnv('task_ready', undefined, 'pipeline'))).toBe('ok');

    // A job's `env` is read once, however many steps share it.
    const env = Object.fromEntries(
      Array.from({ length: 1000 }, (_, i) => [
        `K${String(i)}`,
        `\${{ canopy.event.task_ready.v${String(i)} }}`,
      ]),
    );
    const steps = Array.from({ length: 1000 }, (_, i) => ({
      id: `s${String(i)}`,
      run: 'echo s',
    }));
    const wide: Pipeline = {
      name: 'Wide',
      on: { task_ready: {} },
      jobs: { main: { env, steps } },
    };
    const started = Date.now();
    expect(projectWorkflowTrigger(wide, ROOTS).entryData).toHaveLength(1000);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('follows needs for a job whose condition is only success()', () => {
    const steps = `        - id: one
          run: echo \${{ canopy.event.task_ready.task_path }}`;
    const base = fixture('task_ready', steps);
    const { first, main } = base.jobs;
    if (first === undefined || main === undefined) throw new Error('jobs');
    const under = (condition: string): string => {
      const pipeline: Pipeline = {
        ...base,
        jobs: {
          first: { ...first, if: "canopy.event_name == 'task_ready'" },
          main: { ...main, if: condition },
        },
      };
      const result = setManualEntries(pipeline, ['run', 'new-task'], {
        scheduled: false,
        expressionRoots: ROOTS,
      });
      return result.ok ? 'ok' : result.refusal.kind;
    };
    // `first` never runs on Run, so neither does a job that needs it to
    // succeed.
    expect(under('success()')).toBe('ok');
    expect(under('(success())')).toBe('ok');
    // One that can run without it may run on Run.
    expect(under("success() || inputs.force == 'y'")).toBe('entry-data');
  });

  it('keeps the entry a step and its job both run from', () => {
    const pipeline = fixture(
      '\n    dispatch: {}\n    plan_ready: {}\n    task_ready: {}',
      `        - id: one
          if: (canopy.event_name == 'dispatch' || canopy.event_name == 'task_ready')
          run: echo one`,
    );
    const job = pipeline.jobs.main;
    if (job === undefined) throw new Error('main');
    const filtered: Pipeline = {
      ...pipeline,
      jobs: {
        ...pipeline.jobs,
        main: {
          ...job,
          if: "(canopy.event_name == 'plan_ready' || canopy.event_name == 'task_ready')",
        },
      },
    };
    const entries = (next: WorkflowManualEntry[]): string => {
      const result = setManualEntries(filtered, next, {
        scheduled: false,
        expressionRoots: ROOTS,
      });
      return result.ok ? 'ok' : result.refusal.kind;
    };
    // Each filter keeps an entry, but New task is the only one they share.
    expect(entries(['run', 'approved-plan'])).toBe('entry-used');
    expect(entries(['run', 'new-task'])).toBe('ok');
  });

  it('keeps a boolean condition when an entry filter is added beside it', () => {
    expect(readStepCondition(false)).toBe('false');
    expect(readStepCondition(3)).toBe('3');
    expect(readStepCondition(undefined)).toBe('');
    const text = writeWorkflowCondition(
      {
        entries: ['run'],
        rest: { kind: 'text', text: readStepCondition(false) },
      },
      'canopy',
    );
    expect(text).toBe("canopy.event_name == 'dispatch' && (false)");
    expect(runs(text ?? '', 'dispatch')).toBe(false);
    // Unchanged, the boolean stays a boolean.
    const pipeline = fixture(
      '\n    dispatch: {}\n    task_ready: {}',
      `        - id: one
          if: false
          run: echo one`,
    );
    const same = setWorkflowStepCondition(
      pipeline,
      'main',
      0,
      'false',
      OPTIONS,
    );
    expect(same.ok && same.pipeline).toBe(pipeline);
  });

  it('parses a condition as the executor does', () => {
    const context = buildExpressionContext({});
    const executorParses = (expression: string): boolean => {
      try {
        evaluateExpression(expression, context);
        return true;
      } catch {
        return false;
      }
    };
    const cases = [
      "inputs.a == 'x'",
      "contains(inputs.a, 'x') && !(inputs.b > 2)",
      "(canopy.event_name == 'dispatch' || canopy.event_name == 'task_ready') && (inputs.a != '')",
      "canopy['event'].task_ready.task_path",
      'success() || failure()',
      "join(inputs.list, ', ') == 'a, b'",
      'inputs.a <= 3 && inputs.b >= 1.5',
      'true',
      "inputs.a == 'x",
      "canopy.event_name == 'task_ready' && ((inputs.a == 'x')",
      'inputs.a ==',
      'inputs.',
      'inputs.true',
      '(inputs.a',
      "contains(inputs.a, 'x'",
      'inputs.a $ 2',
      '&& inputs.a',
      // The job runner evaluates `if:` as written, wrapper included.
      '${{ true }}',
      // Names inherited by every object are names, not literals.
      "inputs.constructor == 'yes'",
    ];
    for (const expression of cases)
      expect([expression, parsesAsCondition(expression)]).toEqual([
        expression,
        executorParses(expression),
      ]);
    // Every corpus condition parses.
    for (const { pipeline } of corpus)
      for (const job of Object.values(pipeline.jobs))
        for (const condition of [job.if, ...job.steps.map((step) => step.if)])
          if (typeof condition === 'string')
            expect([condition, parsesAsCondition(condition)]).toEqual([
              condition,
              true,
            ]);
  });

  it('refuses a condition that doesn’t parse, or that its job never reaches', () => {
    const pipeline = fixture(
      '\n    dispatch: {}\n    task_ready: {}',
      PLAIN_STEPS,
    );
    expect(
      kind(
        setWorkflowStepCondition(
          pipeline,
          'main',
          0,
          "canopy.event_name == 'task_ready' && ((inputs.a == 'x')",
          OPTIONS,
        ),
      ),
    ).toBe('unparsed');
    const main = pipeline.jobs.main;
    if (main === undefined) throw new Error('main');
    const taskOnly: Pipeline = {
      ...pipeline,
      jobs: {
        ...pipeline.jobs,
        main: { ...main, if: "canopy.event_name == 'task_ready'" },
      },
    };
    expect(
      kind(
        setWorkflowStepCondition(
          taskOnly,
          'main',
          0,
          "canopy.event_name == 'dispatch'",
          OPTIONS,
        ),
      ),
    ).toBe('entry-job');
    expect(
      kind(
        setWorkflowStepCondition(
          taskOnly,
          'main',
          0,
          "canopy.event_name == 'task_ready'",
          OPTIONS,
        ),
      ),
    ).toBe('ok');
  });

  it('returns the same pipeline when the condition doesn’t change', () => {
    const pipeline = fixture(
      'dispatch',
      `        - id: one
          if: inputs.go == 'y'
          run: echo one`,
    );
    const result = setWorkflowStepCondition(
      pipeline,
      'main',
      0,
      "inputs.go == 'y'",
      OPTIONS,
    );
    expect(result.ok && result.pipeline).toBe(pipeline);
  });
});
